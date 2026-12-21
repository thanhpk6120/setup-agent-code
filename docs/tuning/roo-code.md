# Tinh chỉnh Roo Code (`roo-code`)

## 1. Kiến trúc & vị trí file cấu hình

- **Cài đặt:** VS Code extension (`rooveterinaryinc.roo-cline`).
- **Global settings / rules:**
  - Windows: `%APPDATA%\Code\User\globalStorage\rooveterinaryinc.roo-cline\settings` (fallback `~/.roo/settings`)
  - macOS/Linux: `~/.config/Code/User/globalStorage/rooveterinaryinc.roo-cline/settings`
- **Project rules:** `.roorules` (hoặc custom mode rules trong `.roo/`).
- **Skills:** `~/.roo/skills/` (repo cài `skills/advisor/SKILL.md`).

## 2. Tinh chỉnh tốt nhất theo cộng đồng (2026)

- **Phân tầng model theo Mode (điểm mạnh nhất của Roo Code):**
  - **Architect Mode:** Model reasoning mạnh nhất để lập kế hoạch, thiết kế kiến trúc, chia nhỏ yêu cầu.
  - **Code Mode:** Model tốc độ cao, cân bằng chi phí để viết code và thực thi diff.
  - **Ask Mode (Read-only):** Model nhanh/rẻ để tra cứu tài liệu, hỏi đáp, review chỉ đọc.
  - **Debug Mode:** Model mạnh về đọc log/stacktrace.
- **Quản lý Context Window:** Bật cơ chế **Summary-and-Truncate** khi context đầy để tránh "doom loop" từ lịch sử cũ; dùng cú pháp `@` để chỉ đính kèm file cần thiết thay vì toàn bộ thư mục.
- **Custom Instructions (`.roorules`):** Ghi rõ lệnh build/test/lint và ràng buộc không sửa file config khi chưa được yêu cầu.

## 3. Đối chiếu với `setup-agent-code` hiện tại

**Điểm mạnh đã có:**
- `templates/roo/extra.md` định nghĩa rõ nguyên tắc tuân thủ đúng Mode (`Architect`, `Code`, `Ask`, `Debug`), tạo diff tối giản, và dùng `Ask` mode (`new_task`) cho Independent Reviewer chỉ đọc.
- Tích hợp sẵn skill `advisor` (`templates/roo/skills/advisor/SKILL.md`).

**Lưu ý:**
- Vì Roo Code quản lý model/mode bên trong UI VS Code storage, phần phân tầng model nên cấu hình trực tiếp trong Settings của extension theo gợi ý mục 2.

## 4. Cấu hình áp dụng & Kết quả kiểm thử

- **Trạng thái cài đặt:** **Chưa kiểm chứng / chưa quản lý như CLI độc lập** (extension VS Code).
- **Áp dụng:** Giữ nguyên `templates/roo/extra.md` và `templates/roo/skills/advisor/SKILL.md`.
- **Kết quả kiểm thử:** Bỏ qua smoke test CLI vì Roo Code là VS Code extension.
