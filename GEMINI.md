# Project Rules: Inventory App Backend (Node.js + Express + MongoDB)

## 1. Architecture & Structure
- Follow a strict **Modular Monolith** architecture inside `src/`:
  - `src/config/`: Environment variables, MongoDB connection, Firebase Admin setup.
  - `src/shared/`: Middlewares (`auth`, `rbac`, `errorHandler`, `validate`), `ApiError` class, and money/piaster helpers.
  - `src/modules/<module_name>/`: Each feature (`auth`, `catalog`, `store`, `sessions`, `admin`) is self-contained with `*.model.js`, `*.service.js`, `*.controller.js`, `*.routes.js`, and `*.validation.js`.
- Use ES Modules (`"type": "module"` in `package.json`).

## 2. Financial & Data Precision Rules (CRITICAL)
- **NO FLOATING POINT MONEY:** All prices and totals MUST be stored and calculated as **Integer Piasters** (e.g., 10.50 EGP = `1050`). Never store prices as floats.
- Quantities can be decimals up to 3 decimal places (for weights like `0.250` kg).
- Store `barcodes` as an array of unique strings `String[]` on products to support Multi-Barcode grouping. Empty array `[]` means a loose product without barcode.

## 3. Coding & Execution Standards
- Validate all incoming `req.body`, `req.query`, and `req.params` using **Zod** before reaching controllers.
- Keep controllers thin: controllers only parse request data, call the service layer, and send standardized JSON responses `{ success: true, data, message }`.
- Never install external npm packages without explicitly listing them in the plan first.
- Never modify files outside the scope of the current requested task.
