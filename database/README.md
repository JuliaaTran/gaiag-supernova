# XHDEV-13 · PostgreSQL 18 cho Xanh Hero

Bộ dữ liệu mẫu dùng cho đăng nhập, phân quyền và ví điểm theo Integration Contract v0.3. Mỗi máy có database riêng. Các máy dùng cùng ID, mật khẩu được sinh riêng.

## 1. Chạy lần đầu bằng Docker

Cài Python 3.12 hoặc 3.14 và Docker có Compose v2. Trên Windows và macOS, mở Docker Desktop và đợi ứng dụng báo sẵn sàng. Trên Linux, khởi động Docker Engine. PostgreSQL và psql có sẵn trong container.

Mở thư mục `gaiag-supernova` trong VS Code rồi chọn **Terminal → New Terminal**. Chọn lệnh theo hệ điều hành và dùng cùng cửa sổ đến hết mục 1.

**macOS hoặc Linux** · Terminal

```bash
cd database
python3 -m venv .venv
source .venv/bin/activate
```

**Windows** · Chọn **Command Prompt** trong menu cạnh nút + của Terminal

```bat
cd database
py -3 -m venv .venv
.venv\Scripts\activate.bat
```

**Cả ba hệ điều hành** · Chạy từng dòng. Nếu bước nào báo lỗi, dừng ở bước đó.

```sh
python -m pip install -r requirements.txt
python manage.py config
docker compose up -d --wait
docker compose ps
python manage.py init --docker
python manage.py export --docker
```

- `config` tạo mật khẩu PostgreSQL trong `.env` nếu chưa có. Giữ lại file này để mở lại database.
- Khi Docker báo `healthy`, `init` chạy [schema.sql](schema.sql) và nạp dữ liệu. **Chỉ chạy init một lần trên database mới**. Kết quả cần có 33 tài khoản.
- `export` đọc dữ liệu vào ba file CSV trong `results/<thời điểm UTC>/`. Khi mới nạp, Terminal hiện lần lượt **33**, **6**, **38**. Mỗi lần xuất tạo thư mục mới.

## 2. Tắt và mở lại

Chạy trong thư mục `database`. Không cần chạy lại các bước cài đặt.

| Mục đích | Lệnh |
|---|---|
| Dừng database, giữ dữ liệu | `docker compose down` |
| Mở lại sau khi khởi động Docker | `docker compose up -d --wait` |
| Xem trạng thái | `docker compose ps` |
| Xem lỗi khởi động | `docker compose logs --tail 30 db` |
| Vào PostgreSQL để chạy SQL | `docker compose exec db psql -U xh_local -d xh_poc_local` |

Muốn tắt hẳn Docker Desktop, dừng database trước rồi chọn **Quit Docker Desktop** nếu không còn dự án khác đang chạy. Không thêm `-v` vào lệnh `down` vì tùy chọn đó xóa volume lưu dữ liệu.

Khi mở Terminal mới, vào `database` rồi kích hoạt lại Python nếu cần chạy `manage.py`. Dùng `source .venv/bin/activate` trên macOS/Linux hoặc `.venv\Scripts\activate.bat` trong Command Prompt trên Windows. Gõ `deactivate` để thoát môi trường Python.

Trong psql, thử `SELECT code FROM xh_poc.classes ORDER BY code;`. Kết quả có `class-a` và `class-b`. Nhấn `q` nếu thấy `(END)`. Gõ `\q` để trở về Terminal.

## 3. Tích hợp

<details>
<summary>Kết nối backend và tra ID tài khoản, lớp, nhóm, ví</summary>


| Thông số khi backend chạy trên máy | Giá trị Docker |
|---|---|
| Host và cổng | `127.0.0.1` và `55432` |
| Database và schema | `xh_poc_local` và `xh_poc` |
| User PostgreSQL | `xh_local` |
| Mật khẩu PostgreSQL | Giá trị `XH_DB_PASSWORD` trong `database/.env` |
| Tài khoản đăng nhập ứng dụng | Username và mật khẩu giả trong `database/private/credentials.json` |

Backend dùng tên đầy đủ như `xh_poc.users` hoặc đặt `search_path` cho từng kết nối. Tìm người dùng bằng `username`, kiểm tra `password_hash` bằng Argon2id. Lấy vai trò từ `class_memberships` và quyền chi từ `group_memberships.can_spend` theo đúng lớp, nhóm.

- [Bảng tra theo tình huống](fixtures/cases.csv) · Các cột `target_*` chỉ tài nguyên được truy cập. Ví dụ, `teacher-a` thuộc lớp A, còn `task-b-01` thuộc lớp B.
- [ID đầy đủ](fixtures/manifest.json) · Dùng UUID khi gọi API. `student-01` và `student-02` cùng nhóm 01, chỉ `student-01` có quyền chi trong hai tài khoản này. `student-06` thuộc nhóm 02.
- [Dữ liệu lớp A cho frontend](fixtures/XHDEV-13_Squad-C_fixture.json) · 1 giáo viên, 30 học sinh, 6 nhóm. Lớp B có 1 giáo viên và 1 học sinh để đối chiếu quyền giữa hai lớp.

Chỉ chia sẻ tài khoản cần dùng qua kênh bí mật của nhóm. Không đưa `.env`, `private/`, mật khẩu hoặc chuỗi kết nối vào Git, frontend hay ảnh chụp.

</details>

<details>
<summary>Đối soát dữ liệu B-02 bằng ba truy vấn</summary>


Chạy `python manage.py export --docker` trước và sau một yêu cầu ghi bị từ chối. Dùng cùng database và tạm dừng các thao tác ghi khác khi so sánh.

| Truy vấn | Nội dung cần đối chiếu |
|---|---|
| [01_membership.sql](queries/01_membership.sql) | Lớp, vai trò, nhóm và quyền chi của người gọi |
| [02_task_scope.sql](queries/02_task_scope.sql) | Nhiệm vụ, lớp, học sinh nhận thưởng và ví tương ứng |
| [03_wallet_snapshot.sql](queries/03_wallet_snapshot.sql) | Số dư và các dòng giao dịch của từng ví |

Ví cá nhân bắt đầu ở 0, ví nhóm ở 100. Trước và sau yêu cầu ghi bị từ chối, hai file `03_wallet_snapshot.csv` phải giống nhau, các dòng đều có `balanced=t`. Đối chiếu thêm phản hồi API để xác nhận quyền.

</details>

## 4. Tùy chọn và xử lý lỗi

<details>
<summary>Đặt lại dữ liệu mẫu khi cần</summary>

**Lệnh sau xóa và nạp lại dữ liệu hai lớp, gồm lịch sử ví, giao dịch và vật phẩm đã mua.** Dừng backend và các tiến trình ghi, lưu kết quả cần giữ. Nếu có tệp trên R2, xử lý tệp trước. Lệnh này chỉ thao tác trong PostgreSQL.

```sh
python manage.py reset --docker --confirm RESET_CORE
```

Giữ `private/credentials.json` gốc. Không reset giữa hai thao tác cần so sánh. Nếu schema đã được tạo riêng và chưa có tài khoản, dùng `python manage.py seed --docker`.

</details>

<details>
<summary>Dùng PostgreSQL 18 đã cài trực tiếp</summary>

Khởi động PostgreSQL 18. Tạo môi trường Python như mục 1, cài thư viện bằng `python -m pip install -r requirements.txt`. Dùng công cụ PostgreSQL 18 đã có trong PATH. Ví dụ dưới giả định cổng 5432 và tài khoản local có quyền tạo database. Thay tên user nếu cần.

**macOS/Linux**

```bash
export PGHOST=127.0.0.1 PGPORT=5432 PGUSER="$(whoami)" PGDATABASE=xh_poc_local
```

**Windows Command Prompt**

```bat
set PGHOST=127.0.0.1
set PGPORT=5432
set PGUSER=postgres
set PGDATABASE=xh_poc_local
```

Nếu server yêu cầu mật khẩu, cấu hình file mật khẩu libpq của tài khoản máy. Chạy các lệnh sau cho database mới. Với database đã nạp, chỉ cần lệnh cuối.

```sh
createdb xh_poc_local
python manage.py init
python manage.py export
```

Khi mở Terminal mới, đặt lại các biến PG và kích hoạt môi trường Python. Backend trỏ đến user và cổng vừa chọn.

</details>

<details>
<summary>Xử lý lỗi thường gặp</summary>

- Không tìm thấy `docker` hoặc không kết nối được Docker. Mở Docker rồi chạy `docker compose version` và `docker info`.
- Không tìm thấy `py` trên Windows. Thử `python --version` và dùng `python -m venv .venv` nếu đã có Python 3.12 hoặc 3.14.
- Báo thiếu `psycopg` hoặc `argon2`. Kích hoạt lại môi trường Python rồi cài thư viện theo mục 1.
- Báo đã có schema. Dùng `export` để xem dữ liệu hiện tại trước khi quyết định có cần nạp hay không.
- Sai mật khẩu sau khi mở lại Docker. Kiểm tra file `.env` gốc và biến `XH_DB_PASSWORD` đã đặt trong Terminal. Tạo mật khẩu mới trong file không thay mật khẩu của volume cũ.

</details>
