# Tham chiếu Setting/Config nội bộ — Roo Code (VS Code Extension)

**Nơi lưu thực tế của Roo Code** (chia theo từng loại dữ liệu):
- `globalStorage/rooveterinaryinc.roo-cline/settings/`: chủ yếu lưu `mcp_settings.json` và `custom_modes.yaml`.
- **VS Code `globalState` & `SecretStorage`**: lưu phần lớn cấu hình chế độ, auto-approve, context và API key.
- **VS Code `settings.json`**: các key tiền tố `roo-cline.*`.

---

## 1. Per-Mode Model (Phân tầng model theo chế độ)

| Chế độ (Mode) | Chế độ đó là gì & có tác dụng gì |
| --- | --- |
| **Orchestrator** *(cũ: Boomerang)* | Chế độ điều phối: tự chia bài toán lớn thành các subtask và giao việc sang `Architect`, `Code`, `Debug`, hoặc `Ask`. |
| **Architect** | Chỉ chuyên phân tích yêu cầu, thiết kế hệ thống và lập kế hoạch (ưu tiên model reasoning mạnh nhất). |
| **Code** | Thực thi viết và sửa đổi mã nguồn (ưu tiên model tốc độ nhanh, chất lượng code tốt). |
| **Ask** | Hỏi đáp, giải thích code, tra cứu tài liệu hoặc review chỉ đọc (không chỉnh sửa file; ưu tiên model rẻ/nhanh). |
| **Debug** | Tập trung đọc log/stacktrace, đặt giả thuyết và khoanh vùng nguyên nhân lỗi. |

## 2. API Profiles, Custom Instructions & Language

| Setting | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| **API Configuration Profiles** | Nhiều profile đặt tên | Lưu sẵn nhiều bộ (provider + model + API key); mỗi Mode có thể gắn 1 profile riêng để tối ưu chi phí. |
| **Custom Instructions** | Văn bản tự do | Chỉ dẫn hành vi được chèn vào system prompt ở cấp global hoặc riêng cho từng Mode. |
| **Language** | Mã ngôn ngữ (vd `vi`, `en`) | Đổi ngôn ngữ giao diện extension và ngôn ngữ phản hồi mặc định của Roo Code. |

## 3. Auto-Approve (Tự động duyệt thao tác)

| Setting | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| **Global Master Switch** | `On` / `Off` | Công tắc tổng: `Off` dừng ngay **mọi** auto-approve nhưng vẫn nhớ nguyên các checkbox con đã chọn; `On` kích hoạt lại theo các checkbox con. |
| **Read Operations** | `On` / `Off` | `On`: tự duyệt đọc file, liệt kê thư mục không cần bấm xác nhận. |
| **Write/Edit Operations** | `On` / `Off` | `On`: tự duyệt tạo/sửa file trong workspace. |
| **Terminal Commands** | `On` / `Off` | `On`: tự duyệt lệnh shell nằm trong danh sách allowlist. |
| **Browser Actions** | `On` / `Off` | `On`: tự duyệt mở trang web, click, cuộn, chụp screenshot. |
| **MCP Tools** | `On` / `Off` | `On`: tự duyệt gọi các công cụ từ MCP server đã cấu hình. |
| **Mode Switching / Subtasks** | `On` / `Off` | `On`: cho phép agent tự chuyển mode (vd `Architect` → `Code`) và tạo/đóng subtask. |
| **Retry** | `On` / `Off` | `On`: tự động thử lại request khi API gặp lỗi tạm thời/rate limit. |
| **Max Requests / Max Cost** | Số nguyên / USD | Dừng hỏi xác nhận khi tổng số request hoặc chi phí tự động chạm ngưỡng (tránh đốt tiền nếu agent lặp). |

## 4. Context & Context Condensing (Quản lý ngữ cảnh)

| Setting | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| **Context Condensing Threshold** | `%` hoặc số token | Khi lịch sử hội thoại vượt ngưỡng này, Roo Code tự tóm tắt lại phần cũ để tiếp tục làm việc mà không tràn context window. |
| **Open Tabs Context Limit** | Số tab tối đa | Giới hạn số tab đang mở trên VS Code được gửi kèm vào ngữ cảnh mỗi lượt (giảm token thừa). |
| **Workspace Files Context Limit** | Số file tối đa | Giới hạn số lượng tên file workspace liệt kê trong ngữ cảnh ban đầu. |
| **Git Status Max Files** | Số file tối đa | Giới hạn số file thay đổi từ `git status` đính kèm vào prompt. |
| **Max Diagnostic Messages** | Số lỗi tối đa | Giới hạn số cảnh báo/lỗi linter/Problems pane gửi cho model mỗi lượt. |

## 5. Checkpoints, Diff & Experimental

| Setting | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| **Enable Checkpoints** | `On` / `Off` | `On`: tự chụp snapshot Git cục bộ theo từng bước sửa đổi để bạn dễ xem diff và khôi phục (rollback) nếu agent làm sai. |
| **Diff / Fuzzy Match Precision** | `On`/`Off` & ngưỡng `%` | Bật sửa file dạng diff và điều chỉnh độ lỏng/chặt khi khớp dòng lệnh hơi lệch khoảng trắng. |
| **Experimental Features** | Các công tắc `On`/`Off` | Bật các tính năng đang thử nghiệm của extension (nên tắt nếu ưu tiên ổn định). |

## 6. Browser & Terminal Settings

| Setting | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| **Browser Viewport / Actions** | Kích thước khung / cờ | Thiết lập độ phân giải trình duyệt ảo khi agent mở kiểm thử frontend hoặc chụp ảnh trang. |
| **Terminal Mode** | `Inline` | Chạy và hiển thị log lệnh trực tiếp bên trong khung chat Roo Code. |
| | `Integrated` | Chạy lệnh trong Integrated Terminal chuẩn của VS Code (dễ tương tác thủ công hơn). |
| **Command Output Preview Size** | `Small` / `Medium` / `Large` | Cắt giới hạn độ dài log output gửi vào context (`Small` tiết kiệm token nhất; `Large` giữ nhiều stacktrace hơn). |
| **Command Allowlist / Blocklist** | Danh sách tiền tố lệnh | `Allowlist`: các lệnh an toàn được chạy nhanh không hỏi; `Blocklist`: các lệnh bị chặn cứng không cho chạy tự động. |
| **Write Delay** | Số ms | Đợi một khoảng ngắn sau khi ghi file để watcher/LSP/filesystem kịp đồng bộ trước khi chạy lệnh build/test. |
