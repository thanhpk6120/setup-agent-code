---
description: Chế độ orchestrator cho session này — mọi sửa file phải dispatch trước
---
ORCHESTRATOR_GATE_MODE=orch

Người dùng bắt buộc dùng orchestrator cho session này. Gọi mcp__orchestrator__orchestrate_dispatch (role "implement" cho sửa code, "research"/"plan" cho khảo sát) trước khi Edit/Write, rồi poll bằng mcp__orchestrator__orchestrate_wait.
