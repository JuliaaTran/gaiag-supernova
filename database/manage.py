"""Khởi tạo / nạp / đặt lại fixture. Dùng libpq PG*; không in credential."""
import argparse, os, json, secrets
from datetime import datetime, timezone
import psycopg
from argon2 import PasswordHasher,Type
from common import ROOT, U,G,T,I,C,connect,check,configure

hasher=PasswordHasher(time_cost=2,memory_cost=19456,parallelism=1,type=Type.ID)
def creds(shared):
    file=ROOT/'private'/'credentials.json'
    if not file.exists():
        check(not shared,'DB chung cần credentials.json cấp riêng qua kênh secrets')
        file.parent.mkdir(mode=0o700,exist_ok=True)
        with os.fdopen(os.open(file,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600),'w') as f:
            json.dump({name:secrets.token_urlsafe(24) for name in U},f,indent=2)
    check(os.name == "nt" or file.stat().st_mode & 0o077 == 0,'Cần chmod 600 private/credentials.json')
    vals=json.loads(file.read_text(encoding="utf-8"))
    check(all(isinstance(vals.get(n),str) and len(vals[n])>=16 for n in U),'Thiếu thông tin tài khoản fixture')
    return vals

def seed(c,passwords):
    selected=U
    ids={u['class_id'] for u in selected.values()}
    with c.cursor() as q:
        q.executemany('INSERT INTO classes(id,code) VALUES(%s,%s)',[(v,k) for k,v in C.items() if v in ids])
        q.executemany('INSERT INTO users(id,username,password_hash) VALUES(%s,%s,%s)',
          [(u['user_id'],n,hasher.hash(passwords[n])) for n,u in selected.items()])
        for name,g in G.items():
            if g['class_id'] not in ids: continue
            q.execute('INSERT INTO groups(id,class_id,code) VALUES(%s,%s,%s)',(g['group_id'],g['class_id'],name))
            q.execute('INSERT INTO wallets(id,class_id,owner_group_id,opening_balance,balance) VALUES(%s,%s,%s,100,100)',
                      (g['wallet_id'],g['class_id'],g['group_id']))
        for name,u in selected.items():
            key=(u['class_id'],u['user_id'])
            q.execute('INSERT INTO class_memberships(class_id,user_id,role) VALUES(%s,%s,%s)',key+(u['role'],))
            if u['group_id']:
                q.execute('INSERT INTO group_memberships(group_id,class_id,user_id,can_spend) VALUES(%s,%s,%s,%s)',
                          (u['group_id'],)+key+(u['can_spend'],))
                q.execute('INSERT INTO wallets(id,class_id,owner_user_id) VALUES(%s,%s,%s)',(u['wallet_id'],)+key)
        for name,t in T.items():
            q.execute('INSERT INTO task_instances(id,class_id,code,reward_points) VALUES(%s,%s,%s,%s)',
                      (t['task_instance_id'],t['class_id'],name,t['reward_points']))
            q.execute('INSERT INTO task_assignments(task_instance_id,recipient_id,class_id) VALUES(%s,%s,%s)',
                      (t['task_instance_id'],t['recipient_id'],t['class_id']))
        for name,i in I.items():
            q.execute('INSERT INTO items(id,class_id,code,scope,price_points) VALUES(%s,%s,%s,%s,%s)',
                      (i['item_id'],i['class_id'],name,i['scope'],i['price_points']))
        job=T['task-a-job']
        q.execute("""INSERT INTO job_occurrences(business_key,task_instance_id,recipient_id,due_at)
                     VALUES('job-01',%s,%s,now()-interval '1 minute')""",(job['task_instance_id'],job['recipient_id']))

def reset(c):
    # Dọn đúng tập đã chọn. Không TRUNCATE, CASCADE hoặc DROP.
    selected=U
    ids=list({u['class_id'] for u in selected.values()})
    actors=[u['user_id'] for u in selected.values()]
    p=(ids,)
    c.execute('LOCK TABLE users,classes,groups,class_memberships,group_memberships,wallets,task_instances,task_assignments,items,ledger,ownership,job_occurrences,media,fixture_events,idempotency_requests IN ACCESS EXCLUSIVE MODE')
    check({str(x[0]) for x in c.execute('SELECT id FROM classes')} == set(ids),
          'Database có lớp khác bộ mẫu. Không reset.')
    actual={str(uid) for uid, in c.execute('SELECT user_id FROM class_memberships WHERE class_id=ANY(%s::uuid[])',p)}
    check(actual==set(actors),'Thiếu hoặc thừa tài khoản. Không reset.')
    check(not c.execute('SELECT 1 FROM class_memberships WHERE user_id=ANY(%s::uuid[]) AND NOT(class_id=ANY(%s::uuid[]))',(actors,ids)).fetchone(),'Actor dùng chung nhiều dataset')
    check(not c.execute('SELECT 1 FROM media WHERE class_id=ANY(%s::uuid[]) AND cleaned_at IS NULL',p).fetchone(),'B1 cần dọn object tạm trước và đánh dấu cleaned_at')
    c.execute('DELETE FROM ownership WHERE wallet_id IN (SELECT id FROM wallets WHERE class_id=ANY(%s::uuid[]))',p)
    c.execute('DELETE FROM ledger WHERE class_id=ANY(%s::uuid[])',p)
    c.execute('DELETE FROM job_occurrences WHERE task_instance_id IN (SELECT id FROM task_instances WHERE class_id=ANY(%s::uuid[]))',p)
    c.execute('DELETE FROM idempotency_requests WHERE actor_id=ANY(%s::uuid[])',(actors,))
    for table in ('fixture_events','media','task_assignments','task_instances','items','wallets','group_memberships','class_memberships','groups'):
        c.execute('DELETE FROM '+table+' WHERE class_id=ANY(%s::uuid[])',p)
    c.execute('DELETE FROM users WHERE id=ANY(%s::uuid[])',(actors,))
    c.execute('DELETE FROM classes WHERE id=ANY(%s::uuid[])',p)


def export_csv(conn):
    """Ba truy vấn đọc cùng một thời điểm, mỗi lần xuất có thư mục riêng."""
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    folder = ROOT / "results" / stamp
    folder.mkdir(mode=0o700, parents=True)
    names = ("01_membership", "02_task_scope", "03_wallet_snapshot")
    with conn.transaction(), conn.cursor() as cur:
        cur.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        for name in names:
            query = (ROOT / "queries" / (name + ".sql")).read_text(encoding="utf-8")
            statement = "COPY (\n" + query.strip().removesuffix(";") + "\n) TO STDOUT WITH CSV HEADER ENCODING 'UTF8'"
            with (folder / (name + ".csv")).open("xb") as f, cur.copy(statement) as data:
                for block in data:
                    f.write(block)
            print(name, cur.rowcount)
    print("Đã xuất đủ 3 file tại", folder.relative_to(ROOT))


def main():
    parser = argparse.ArgumentParser(description="Quản lý dữ liệu mẫu XHDEV-13")
    parser.add_argument("action", choices=["config", "init", "seed", "export", "reset"])
    env = parser.add_mutually_exclusive_group()
    env.add_argument("--docker", action="store_true", help="PostgreSQL của compose.yaml")
    env.add_argument("--shared", action="store_true", help="DB PoC riêng đã được duyệt")
    parser.add_argument("--confirm")
    args = parser.parse_args()
    if args.action == "config":
        check(not args.shared, "config chỉ dùng cho Docker local.")
        configure()
        return
    if args.action == "reset":
        check(args.confirm == "RESET_CORE", "Cần xác nhận --confirm RESET_CORE.")
    with connect(blank=args.action == "init", shared=args.shared, docker=args.docker) as conn:
        if args.action == "export":
            export_csv(conn)
            return
        if args.action != "init":
            has_accounts = conn.execute("SELECT 1 FROM users LIMIT 1").fetchone()
            if has_accounts:
                check(args.action == "reset", "DB đã có tài khoản. Không cần seed lại.")
                check((ROOT / "private/credentials.json").is_file(), "Cần file credentials.json gốc.")
        passwords = creds(args.shared)
        if args.action == "init":
            conn.execute((ROOT / "schema.sql").read_text(encoding="utf-8"))
        with conn.transaction():
            if args.action == "reset":
                reset(conn)
            seed(conn, passwords)
        print(args.action, "OK · số tài khoản vừa nạp:", len(U))


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, psycopg.Error, OSError, ValueError) as exc:
        raise SystemExit(str(exc).splitlines()[0]) from None
