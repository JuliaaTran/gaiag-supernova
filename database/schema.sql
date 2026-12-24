-- XHDEV-13 · B2 0.4.0 · Contract B1 v0.3 · PostgreSQL 18
-- Migration 001 trên DB PoC rỗng. Dừng nếu schema đã có.
BEGIN;
DO $$ BEGIN
 IF current_setting('server_version_num')::int / 10000 <> 18 THEN
  RAISE EXCEPTION 'XHDEV-13 requires PostgreSQL 18';
 END IF;
END $$;
CREATE SCHEMA xh_poc;
COMMENT ON SCHEMA xh_poc IS 'XHDEV-13 dedicated fixture 0.4.0';
REVOKE ALL ON SCHEMA xh_poc FROM PUBLIC;
SET LOCAL search_path = xh_poc, pg_catalog;

-- B-02. Tên hiển thị và mã fixture không thay UUID.
CREATE TABLE users (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 username text NOT NULL UNIQUE CHECK (btrim(username)<>''),
 password_hash text NOT NULL CHECK (password_hash LIKE '$argon2id$%')
);
CREATE TABLE classes (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 code text NOT NULL UNIQUE CHECK (btrim(code)<>'')
);
CREATE TABLE groups (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 class_id uuid NOT NULL REFERENCES classes(id),
 code text NOT NULL CHECK (btrim(code)<>''),
 UNIQUE (class_id, code), UNIQUE (id, class_id)
);
CREATE TABLE class_memberships (
 class_id uuid REFERENCES classes(id),
 user_id uuid REFERENCES users(id),
 role text NOT NULL CHECK (role IN ('TEACHER','STUDENT')),
 PRIMARY KEY (class_id,user_id)
);
CREATE INDEX memberships_by_user ON class_memberships(user_id,class_id);
CREATE TABLE group_memberships (
 group_id uuid NOT NULL,
 class_id uuid NOT NULL,
 user_id uuid NOT NULL,
 can_spend boolean NOT NULL DEFAULT false,
 PRIMARY KEY (group_id,user_id),
 FOREIGN KEY (group_id,class_id) REFERENCES groups(id,class_id),
 FOREIGN KEY (class_id,user_id) REFERENCES class_memberships(class_id,user_id)
);
CREATE INDEX groups_by_actor ON group_memberships(class_id,user_id);
CREATE TABLE wallets (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 class_id uuid NOT NULL REFERENCES classes(id),
 owner_user_id uuid,
 owner_group_id uuid,
 opening_balance integer NOT NULL DEFAULT 0 CHECK (opening_balance>=0),
 balance integer NOT NULL DEFAULT 0 CHECK (balance>=0),
 CHECK (num_nonnulls(owner_user_id,owner_group_id)=1),
 FOREIGN KEY (class_id,owner_user_id) REFERENCES class_memberships,
 FOREIGN KEY (owner_group_id,class_id) REFERENCES groups(id,class_id),
 UNIQUE (class_id,owner_user_id), UNIQUE (class_id,owner_group_id),
 UNIQUE (id,class_id), UNIQUE (id,class_id,owner_user_id)
);
CREATE TABLE task_instances (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 class_id uuid NOT NULL REFERENCES classes,
 code text NOT NULL,
 reward_points integer NOT NULL CHECK (reward_points>0),
 UNIQUE (class_id,code), UNIQUE (id,class_id), UNIQUE (id,reward_points)
);
CREATE TABLE task_assignments (
 task_instance_id uuid NOT NULL,
 recipient_id uuid NOT NULL,  -- users.id của học sinh được giao
 class_id uuid NOT NULL,
 PRIMARY KEY (task_instance_id,recipient_id),
 UNIQUE (task_instance_id,recipient_id,class_id),
 FOREIGN KEY (task_instance_id,class_id) REFERENCES task_instances(id,class_id),
 FOREIGN KEY (class_id,recipient_id) REFERENCES wallets(class_id,owner_user_id)
);

-- B-03..05. Tên operation trong DB là credit / spend / fixture.
CREATE TABLE items (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 class_id uuid NOT NULL REFERENCES classes,
 code text NOT NULL,
 scope text NOT NULL CHECK (scope IN ('personal','group')),
 price_points integer NOT NULL CHECK (price_points>0),
 active boolean NOT NULL DEFAULT true,
 UNIQUE (class_id,code), UNIQUE (id,class_id)
);
CREATE DOMAIN request_token AS text
 CHECK ((VALUE COLLATE "C") ~ '^[!-~]{1,128}$');
CREATE TABLE idempotency_requests (
 actor_id uuid NOT NULL REFERENCES users(id),
 operation text NOT NULL CHECK (operation IN ('credit','spend','fixture')),
 request_key request_token NOT NULL,
 payload_hash text NOT NULL CHECK (payload_hash<>''),
 http_status smallint CHECK (http_status BETWEEN 200 AND 499),
 response_body jsonb,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (actor_id,operation,request_key),
 CHECK ((response_body IS NULL)=(http_status IS NULL))
);
CREATE TABLE job_occurrences (
 business_key text PRIMARY KEY CHECK (btrim(business_key)<>''),
 task_instance_id uuid NOT NULL,
 recipient_id uuid NOT NULL,
 due_at timestamptz NOT NULL,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','done')),
 completed_at timestamptz,
 CHECK ((status='done')=(completed_at IS NOT NULL)),
 FOREIGN KEY (task_instance_id,recipient_id) REFERENCES task_assignments,
 UNIQUE (business_key,task_instance_id,recipient_id)
);
CREATE INDEX pending_jobs ON job_occurrences(due_at) WHERE status='pending';
CREATE TABLE ledger (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 class_id uuid NOT NULL,
 wallet_id uuid NOT NULL,
 actor_id uuid NOT NULL,
 operation text NOT NULL CHECK (operation IN ('credit','spend')),
 request_key request_token NOT NULL,
 delta integer NOT NULL,
 task_instance_id uuid,
 recipient_id uuid,
 item_id uuid,
 business_key text UNIQUE,
 created_at timestamptz NOT NULL DEFAULT now(),
 CHECK ((operation='credit' AND delta>0 AND task_instance_id IS NOT NULL
     AND recipient_id IS NOT NULL AND item_id IS NULL)
     OR (operation='spend' AND delta<0 AND item_id IS NOT NULL AND task_instance_id IS NULL
     AND recipient_id IS NULL AND business_key IS NULL)),
 FOREIGN KEY (class_id,actor_id) REFERENCES class_memberships,
 FOREIGN KEY (wallet_id,class_id) REFERENCES wallets(id,class_id),
 FOREIGN KEY (wallet_id,class_id,recipient_id) REFERENCES wallets(id,class_id,owner_user_id),
 FOREIGN KEY (task_instance_id,recipient_id,class_id)
    REFERENCES task_assignments(task_instance_id,recipient_id,class_id),
 FOREIGN KEY (task_instance_id,delta) REFERENCES task_instances(id,reward_points),
 FOREIGN KEY (item_id,class_id) REFERENCES items(id,class_id),
 FOREIGN KEY (business_key,task_instance_id,recipient_id)
    REFERENCES job_occurrences(business_key,task_instance_id,recipient_id),
 FOREIGN KEY (actor_id,operation,request_key) REFERENCES idempotency_requests,
 UNIQUE (actor_id,operation,request_key),
 UNIQUE (task_instance_id,recipient_id),
 UNIQUE (id,wallet_id,item_id)
);
CREATE INDEX ledger_by_wallet ON ledger(wallet_id,created_at);
CREATE INDEX rewards_by_class ON ledger(class_id,recipient_id) WHERE operation='credit';
CREATE TABLE ownership (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 ledger_id uuid NOT NULL UNIQUE,
 wallet_id uuid NOT NULL,
 item_id uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY (ledger_id,wallet_id,item_id) REFERENCES ledger(id,wallet_id,item_id)
);
CREATE INDEX inventory_by_wallet ON ownership(wallet_id,item_id);

-- B-06. Chỉ lưu object key, không lưu URL ký hay token.
CREATE TABLE media (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 class_id uuid NOT NULL,
 owner_user_id uuid NOT NULL,
 group_id uuid,
 pending_key text NOT NULL UNIQUE CHECK (btrim(pending_key)<>''),
 final_key text UNIQUE CHECK (btrim(final_key)<>'' AND final_key<>pending_key),
 content_type text NOT NULL CHECK (content_type='image/png'),
 size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 5000000),
 expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','READY','EXPIRED')),
 ready_at timestamptz,
 cleaned_at timestamptz,
 FOREIGN KEY (class_id,owner_user_id) REFERENCES class_memberships,
 FOREIGN KEY (group_id,class_id) REFERENCES groups(id,class_id),
 FOREIGN KEY (group_id,owner_user_id) REFERENCES group_memberships,
 CHECK (expires_at>created_at),
 CHECK ((state='READY' AND final_key IS NOT NULL AND ready_at IS NOT NULL)
     OR (state<>'READY' AND final_key IS NULL AND ready_at IS NULL)),
 CHECK (cleaned_at IS NULL OR state<>'PENDING')
);
CREATE INDEX media_cleanup ON media(expires_at) WHERE state='PENDING';
CREATE INDEX media_owners ON media(class_id,owner_user_id);
-- B-07. Không tin run_id từ client. Server lấy run_id từ môi trường.
CREATE TABLE fixture_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 run_id text NOT NULL CHECK (btrim(run_id)<>''),
 actor_id uuid NOT NULL,
 class_id uuid NOT NULL,
 request_key request_token NOT NULL,
 event_type text NOT NULL CHECK (btrim(event_type)<>''),
 created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY (class_id,actor_id) REFERENCES class_memberships,
 UNIQUE (actor_id,request_key)
);
CREATE INDEX fixture_by_run ON fixture_events(run_id,class_id);

-- Không có dòng thưởng thì bảng xếp hạng rỗng. B1 phải kiểm membership trước khi đọc.
CREATE VIEW leaderboard AS
 SELECT l.class_id,l.recipient_id,sum(l.delta) AS total_earned
 FROM ledger l WHERE l.operation='credit'
 GROUP BY l.class_id,l.recipient_id;
CREATE VIEW wallet_audit AS
 SELECT w.class_id,w.id AS wallet_id,w.opening_balance,w.balance,
  coalesce(sum(l.delta),0) AS net_delta,
  w.opening_balance+coalesce(sum(l.delta),0) AS expected_balance,
  count(l.id) AS entries, count(l.item_id) AS spends,count(o.id) AS purchases
 FROM wallets w LEFT JOIN ledger l ON l.wallet_id=w.id
 LEFT JOIN ownership o ON o.ledger_id=l.id GROUP BY w.id;
COMMIT;
