"""Đọc ID fixture và giới hạn kết nối trong phạm vi XHDEV-13."""
import json
import os
import secrets
from pathlib import Path

import psycopg

ROOT = Path(__file__).resolve().parent
MARKER = "XHDEV-13 dedicated fixture 0.4.0"
M = json.loads((ROOT / "fixtures/manifest.json").read_text(encoding="utf-8"))
U, G, T, I, C = [M[k] for k in ("users", "groups", "tasks", "items", "classes")]


def check(ok, message):
    if not ok:
        raise RuntimeError(message)


def configure():
    """Chỉ sinh mật khẩu local khi chưa có .env."""
    path = ROOT / ".env"
    if path.exists():
        print("Giữ nguyên .env hiện có.")
        return
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "w", encoding="ascii") as f:
        f.write("XH_DB_PASSWORD=" + secrets.token_hex(24) + "\n")
    print("Đã tạo .env cho Docker.")


def connect(*, blank=False, shared=False, docker=False):
    options = {}
    if docker:
        check(not shared, "Chọn một môi trường.")
        path = ROOT / ".env"
        check(path.is_file(), "Thiếu .env. Nếu đã có volume, khôi phục file gốc.")
        lines = path.read_text(encoding="utf-8-sig").splitlines()
        values = [s.partition("=")[2] for s in lines if s.startswith("XH_DB_PASSWORD=")]
        check(len(values) == 1 and values[0], "Cần một dòng XH_DB_PASSWORD trong .env.")
        options.update(host="127.0.0.1", hostaddr="127.0.0.1", port=55432,
                       user="xh_local", dbname="xh_poc_local", password=values[0])

    conn = psycopg.connect(autocommit=True, connect_timeout=10,
        options="-c search_path=xh_poc,pg_catalog -c statement_timeout=30000 -c lock_timeout=15000",
        **options)
    try:
        info = conn.info
        check(info.server_version // 10000 == 18, "Cần PostgreSQL 18.")
        if shared:
            check(info.dbname == os.getenv("XH_APPROVED_DB")
                  and info.host == os.getenv("XH_APPROVED_HOST") and info.host
                  and os.getenv("XH_CONFIRM_POC") == "DEDICATED_XHDEV13_POC"
                  and info.dbname not in ("postgres", "template0", "template1"),
                  "Chưa xác nhận DB PoC riêng.")
        else:
            check((info.host.startswith("/") or
                   (info.host in ("localhost", "127.0.0.1", "::1")
                    and info.hostaddr in ("127.0.0.1", "::1")))
                  and info.dbname in ("xh_poc_local", "xh_poc_test", "xh_b05_test", "xh_b06_test"),
                  "Chỉ dùng database PoC local riêng.")
        marker = conn.execute(
            "SELECT obj_description(oid,'pg_namespace') FROM pg_namespace WHERE nspname='xh_poc'"
        ).fetchone()
        if blank:
            check(marker is None, "Đã có xh_poc. Không chạy lại init. Dùng export để xem dữ liệu.")
        else:
            check(marker == (MARKER,), "Thiếu schema xh_poc hoặc sai phiên bản.")
        return conn
    except Exception:
        conn.close()
        raise
