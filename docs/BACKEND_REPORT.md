# Inventory App Backend — Comprehensive Technical Report & API Contract

**Document Version:** 1.0.0  
**Package:** `inventory-app-backend` (`v1.0.0`)  
**Runtime:** Node.js (ES Modules, `"type": "module"`)  
**Target Consumers:** Flutter Mobile Client & Operations/Backend Engineering

---

## 1. Executive Overview & Tech Stack

### 1.1 Architectural Style
The backend is structured as a **Modular Monolith** with strict layered separation of concerns inside `src/`:
- **Routes (`*.routes.js`)**: Bind HTTP endpoints, authentication (`auth`), RBAC (`requireRole`), and Zod request validation (`validate`).
- **Controllers (`*.controller.js`)**: Thin HTTP adapters wrapped in `asyncHandler` that parse validated request payloads, invoke the service layer, and return a standardized JSON envelope:
  - Success: `{ "success": true, "data": <payload>, "message": "<string>" }`
  - Error: `{ "success": false, "message": "<string>", "errors": [...] }` (plus `stack` in `development` mode).
- **Services (`*.service.js`)**: Encapsulate all business logic, MongoDB ACID transactions, idempotency, conflict resolution, and external integrations (Google OAuth, Firebase FCM).
- **Models (`*.model.js`)**: Mongoose schemas, validators, hooks/setters, serialization transforms, and partial unique indexes.
- **Validation (`*.validation.js`)**: Zod schemas validating `req.params`, `req.query`, and `req.body` before controllers execute.

### 1.2 Core Technology Stack

| Layer / Concern | Technology / Package | Version (`package.json`) | Purpose in Codebase |
| :--- | :--- | :--- | :--- |
| **Web Framework** | `express` | `^5.3.0` | HTTP routing, JSON/URL-encoded body parsing (`5mb` limit), Express 5 async compatibility |
| **Database & ODM** | `mongoose` (MongoDB Atlas / MongoDB) | `^9.13.1` | Schema enforcement, partial unique indexes, ACID `withTransaction` |
| **Schema Validation** | `zod` | `^4.6.7` | Environment variable validation (`src/config/env.js`) & request validation (`validate` middleware) |
| **Authentication** | `jsonwebtoken`, `bcryptjs`, `google-auth-library` | `^9.0.3`, `^3.0.3`, `^11.3.4` | Dual JWT (`accessToken` + `refreshToken`), bcrypt (12 salt rounds), Google ID token verification |
| **Push Notifications** | `firebase-admin` | `^14.5.1` | Modular Firebase Admin Messaging (`getMessaging`) for `catalog_updates` FCM topic broadcast |
| **Security & Middleware** | `helmet`, `cors`, `express-rate-limit`, `morgan` | `^8.3.0`, `^2.8.6`, `^8.7.5`, `^1.12.1` | Security headers, CORS origin filtering, IP rate limiting, HTTP request logging |
| **Environment & Dev** | `dotenv`, `nodemon` | `^18.0.10`, `^3.1.14` | `.env` loading and local development hot-reload |
| **Testing** | Built-in `node --test` | Node Native | Unit & HTTP integration tests using `node:test`, `node:assert/strict`, and `mock` |

---

## 2. Project Directory Structure

```text
e:\inventory-app-backend\
├── .env.example                              # Environment variable template (Server, DB, JWT, Google, Admin, Firebase)
├── GEMINI.md                                 # Project architectural & financial precision rules
├── package.json                              # ESM manifest ("type": "module"), scripts (start, dev, seed, test)
├── data/
│   └── master-catalog.sample.json            # 15 sample Egyptian retail products (Arabic names, multi-barcode & loose items)
├── docs/
│   ├── BACKEND_REPORT.md                     # This technical report & Flutter API contract
│   └── Inventory_App.postman_collection.json # Postman v2.1 collection covering all 6 route groups + auto-token scripts
├── src/
│   ├── app.js                                # Express app setup: Helmet, CORS, Morgan, 5MB parsers, sanitize, rate limiters, routes, 404, errorHandler
│   ├── server.js                             # HTTP server bootstrap, MongoDB connection, graceful SIGTERM/SIGINT & uncaught error handlers
│   ├── config/
│   │   ├── db.js                             # Mongoose connectDB/disconnectDB + runtime error/disconnected/reconnected listeners
│   │   ├── env.js                            # Zod-validated, frozen env config (exits with code 1 on missing/invalid vars)
│   │   └── firebase.js                       # Lazy Firebase Admin initialization (isFirebaseConfigured, getFirebaseMessaging)
│   ├── modules/
│   │   ├── admin/
│   │   │   ├── admin.controller.js           # Pending review list/approve/reject & FCM broadcast controllers
│   │   │   ├── admin.routes.js               # /api/admin/* routes (all guarded by auth + requireRole('ADMIN'))
│   │   │   ├── admin.service.js              # Review resolution (new/attach MasterProduct), catalogVersion bump, FCM topic send
│   │   │   ├── admin.validation.js           # Zod schemas for review actions & broadcast payload
│   │   │   └── pendingReview.model.js        # PendingReview schema + partial unique index on { barcode: 1 } where status: 'PENDING'
│   │   ├── auth/
│   │   │   ├── auth.controller.js            # Google signup/login, phone login, refresh, reset-password, logout, me
│   │   │   ├── auth.routes.js                # /api/auth/* routes
│   │   │   ├── auth.service.js               # Google OAuth verification (+ DEV_MOCK), bcrypt, JWT issuance, refresh rotation & reuse detection
│   │   │   ├── auth.validation.js            # Egyptian phone normalization (01[0125]xxxxxxxx) & auth Zod schemas
│   │   │   └── user.model.js                 # User schema + toJSON/toObject stripSensitiveFields transform
│   │   ├── catalog/
│   │   │   ├── catalog.controller.js         # Master catalog CRUD/search controllers
│   │   │   ├── catalog.routes.js             # /api/catalog/master routes (POST/PATCH ADMIN-only, GET authenticated)
│   │   │   ├── catalog.service.js            # getNextCatalogVersion, barcode conflict checks, paginated search
│   │   │   ├── catalog.validation.js         # Zod schemas for master product creation/update/listing
│   │   │   └── masterProduct.model.js        # MasterProduct schema + partial unique index on { barcodes: 1 }
│   │   ├── sessions/
│   │   │   ├── inventorySession.model.js     # InventorySession & embedded sessionItemSchema (integer piasters, 3-decimal quantity)
│   │   │   ├── sessions.controller.js        # Finalize (201/200), list, and getById controllers
│   │   │   ├── sessions.routes.js            # /api/sessions/* routes (auth-protected)
│   │   │   ├── sessions.service.js           # Atomic withTransaction finalization, sessionUuid idempotency, PendingReview atomic upsert
│   │   │   └── sessions.validation.js        # Zod schemas for one-shot finalize payload (items + catalogUpdates)
│   │   └── store/
│   │       ├── store.controller.js           # Sync master & store product CRUD controllers
│   │       ├── store.routes.js               # /api/store/* routes (auth-protected)
│   │       ├── store.service.js              # Non-destructive incremental sync engine + store CRUD + soft delete
│   │       ├── store.validation.js           # Zod schemas supporting EGP-to-piaster auto-conversion or direct integer piasters
│   │       └── storeProduct.model.js         # StoreProduct schema + per-store active partial unique index on { storeId: 1, barcodes: 1 }
│   ├── scripts/
│   │   └── seedMasterCatalog.js              # Idempotent CLI seeder (`npm run seed`) with Zod validation & duplicate checks
│   └── shared/
│       ├── middlewares/
│       │   ├── auth.js                       # Bearer JWT verification + active User lookup -> attaches req.user
│       │   ├── errorHandler.js               # Global error normalizer (ApiError, ZodError, Mongoose ValidationError/CastError/11000, JWT)
│       │   ├── rbac.js                       # requireRole(...allowedRoles) -> 403 Forbidden
│       │   ├── sanitize.js                   # Recursive NoSQL injection stripper (removes keys starting with '$' or containing '.')
│       │   └── validate.js                   # Zod middleware for params/query/body (handles Express 5 read-only req.query)
│       └── utils/
│           ├── ApiError.js                   # Operational HTTP error class
│           ├── asyncHandler.js               # Async Express wrapper forwarding rejections to next()
│           ├── money.js                      # egpToPiasters() & piastersToEgp() integer-safe currency helpers
│           ├── product.js                    # PRODUCT_UNITS enum, normalizeBarcodes(), escapeRegex()
│           └── validation.js                 # Shared Zod schemas: objectIdSchema, productUnitSchema, barcodesSchema
└── tests/
    ├── auth.dev-fallback.test.js             # 2 tests: DEV_MOCK Google token parsing & rejection
    ├── auth.test.js                          # 10 tests: Auth validation, RBAC, token reuse detection, full HTTP auth lifecycle
    ├── catalog-store.test.js                 # 5 tests: Partial unique indexes, integer piasters, Master/Store CRUD, non-destructive sync
    └── sessions-admin.test.js                # 5 tests: 5MB payload, ACID finalization, 11000 races, PendingReview dedup, Admin & FCM
```

---

## 3. Database Models, Indexes & Integrity Rules

### 3.1 Financial & Domain Precision Rules
- **Integer Piasters Only (`القرش`)**: All monetary fields (`costPricePiasters`, `sellingPricePiasters`, `lineTotalCostPiasters`, `totalCostPiasters`, `totalExpectedProfitPiasters`) are stored and computed strictly as non-negative **safe integers** (`Number.isSafeInteger(v) && v >= 0`). Floating-point prices are rejected at both the Zod validation layer and Mongoose schema validators.
  - Conversion helpers in `src/shared/utils/money.js`: `egpToPiasters(amount)` rounds `Number(amount) * 100` and normalizes `-0` to `0`; `piastersToEgp(piasters)` converts back to 2-decimal EGP.
- **Fractional Quantities (`الكمية`)**: `quantity` in `InventorySession.items` must be `> 0` with at most **3 decimal places** (e.g., `0.250` kg for loose/weighed goods), validated via `Math.abs(value * 1000 - Math.round(value * 1000)) < 1e-9`.
- **Supported Arabic Product Units (`PRODUCT_UNITS`)**: `['قطعة', 'كيلو', 'علبة', 'كرتونة', 'لتر']` (default: `'قطعة'`). Default category is `'عام'`.
- **Multi-Barcode Normalization**: `normalizeBarcodes()` trims entries, removes empty strings, and deduplicates while preserving insertion order. An empty array `[]` represents a **loose product** (`منتج سايب`) without a barcode.

### 3.2 Model Breakdown

#### 1. `User` (`src/modules/auth/user.model.js`)
Represents a store account (`OWNER`) or system administrator (`ADMIN`).
- **Fields:**
  - `googleId` (`String`, required, unique, indexed)
  - `email` (`String`, required, unique, lowercase, trimmed)
  - `phone` (`String`, required, unique, trimmed — normalized to Egyptian mobile format `01[0125]xxxxxxxx`)
  - `passwordHash` (`String`, required, `select: false`)
  - `storeName` (`String`, required, trimmed)
  - `role` (`String`, enum `['OWNER', 'ADMIN']`, default `'OWNER'`)
  - `refreshTokenHash` (`String`, `select: false` — SHA-256 hex digest of active refresh token)
  - `lastSyncedCatalogVersion` (`Number`, default `0`)
  - `isActive` (`Boolean`, default `true`)
  - `timestamps: true` (`createdAt`, `updatedAt`)
- **Serialization Integrity:** `toJSON` and `toObject` transforms strip `passwordHash`, `refreshTokenHash`, and `__v`.

#### 2. `MasterProduct` (`src/modules/catalog/masterProduct.model.js`)
Global reference catalog managed by `ADMIN` users and synced incrementally to stores.
- **Fields:**
  - `name` (`String`, required, trimmed, indexed)
  - `category` (`String`, default `'عام'`, trimmed)
  - `unit` (`String`, enum `PRODUCT_UNITS`, default `'قطعة'`)
  - `barcodes` (`[String]`, default `[]`, setter `normalizeBarcodes`)
  - `catalogVersion` (`Number`, required, default `1`, indexed)
  - `isActive` (`Boolean`, default `true`)
  - `timestamps: true`
- **Indexes:**
  - **Global Partial Unique Barcode Index:** `{ barcodes: 1 }` with `{ unique: true, partialFilterExpression: { 'barcodes.0': { $exists: true } } }`. Guarantees no two master products share a barcode while permitting multiple loose products (`barcodes: []`).
- **Incremental `catalogVersion`:** Every `createMasterProduct`, `updateMasterProduct`, or `approvePendingReview` queries `MasterProduct.findOne().sort({ catalogVersion: -1 })` and sets `catalogVersion = latest + 1`, enabling delta syncs (`catalogVersion > user.lastSyncedCatalogVersion`).

#### 3. `StoreProduct` (`src/modules/store/storeProduct.model.js`)
Merchant-specific catalog item (either linked to a `MasterProduct` via `masterProductId` or custom with `masterProductId: null`).
- **Fields:**
  - `storeId` (`ObjectId` ref `'User'`, required, indexed)
  - `masterProductId` (`ObjectId` ref `'MasterProduct'`, default `null`, indexed)
  - `name` (`String`, required, trimmed, indexed)
  - `category` (`String`, default `'عام'`, trimmed)
  - `unit` (`String`, enum `PRODUCT_UNITS`, default `'قطعة'`)
  - `barcodes` (`[String]`, default `[]`, setter `normalizeBarcodes`)
  - `costPricePiasters` (`Number`, default `0`, non-negative safe integer)
  - `sellingPricePiasters` (`Number | null`, default `null`, `null` or non-negative safe integer)
  - `isDeleted` (`Boolean`, default `false`, indexed)
  - `timestamps: true`
- **Indexes & Soft-Delete Lifecycle:**
  - **Per-Store Active Partial Unique Barcode Index:** `{ storeId: 1, barcodes: 1 }` with `{ unique: true, partialFilterExpression: { 'barcodes.0': { $exists: true }, isDeleted: false } }`.
  - **Cross-Store Isolation:** Different stores can hold identical barcodes independently.
  - **Soft Delete (`DELETE /api/store/products/:id`):** Sets `isDeleted = true` and clears `barcodes = []`. This immediately frees the barcodes for reuse in new products within the same store, while retaining `masterProductId` so future `sync-master` calls **never** resurrect a deleted master-linked product.

#### 4. `InventorySession` (`src/modules/sessions/inventorySession.model.js`)
Immutable historical snapshot of a completed stocktake (`جرد`).
- **Fields:**
  - `sessionUuid` (`String`, required, unique, trimmed, indexed) — client-generated UUID for strict idempotency.
  - `storeId` (`ObjectId` ref `'User'`, required, indexed)
  - `name` (`String`, required, trimmed)
  - `status` (`String`, enum `['COMPLETED']`, default `'COMPLETED'`)
  - `startedAt` (`Date`, required)
  - `completedAt` (`Date`, default `Date.now`)
  - `items` (`[sessionItemSchema]`, required, min length 1) — frozen snapshot with `storeProductId`, `name`, `category`, `unit`, `barcodes`, `quantity` (positive, ≤3 decimals), `costPricePiasters`, `sellingPricePiasters`, `lineTotalCostPiasters` (server-computed `Math.round(quantity * costPricePiasters)`).
  - `totalItemsCount` (`Number`, required, non-negative integer)
  - `totalCostPiasters` (`Number`, required, non-negative integer)
  - `totalExpectedProfitPiasters` (`Number | null`, default `null` — `null` if no item has a selling price; otherwise `Math.max(0, sum(Math.round(quantity * (sellingPricePiasters - costPricePiasters))))`).
  - `timestamps: true`
- **Compound Index:** `{ storeId: 1, completedAt: -1 }` for fast paginated history listing.

#### 5. `PendingReview` (`src/modules/admin/pendingReview.model.js`)
Crowdsourced queue of unknown barcodes discovered by stores during inventory finalization.
- **Fields:**
  - `barcode` (`String`, required, trimmed, indexed)
  - `suggestedNames` (`[String]`, default `[]` — deduplicated set of merchant-entered names)
  - `unit` (`String`, enum `PRODUCT_UNITS`, default `'قطعة'`)
  - `category` (`String`, default `'عام'`, trimmed)
  - `submittedByStores` (`[ObjectId]` ref `'User'`, default `[]`)
  - `submissionCount` (`Number`, default `1`, min `1` — always equals `$size: '$submittedByStores'`)
  - `status` (`String`, enum `['PENDING', 'APPROVED', 'REJECTED']`, default `'PENDING'`, indexed)
  - `resolvedMasterProductId` (`ObjectId` ref `'MasterProduct'`, default `null`)
  - `timestamps: true`
- **Index:** Partial unique index `{ barcode: 1 }` with `{ unique: true, partialFilterExpression: { status: 'PENDING' } }`, ensuring at most one active `PENDING` review exists per unknown barcode.

---

## 4. Security, Concurrency & Fault-Tolerance Architecture

### 4.1 HTTP & Input Security (`src/app.js`, `src/shared/middlewares/`)
- **Helmet (`helmet()`)**: Sets hardened HTTP response headers.
- **CORS (`cors({ origin, credentials: true })`)**: Supports `*` or comma-separated origin allowlists via `CORS_ORIGIN`.
- **Body Limits**: `express.json({ limit: '5mb' })` and `express.urlencoded({ extended: true, limit: '5mb' })` to accommodate large offline-first inventory session payloads (1,200+ items).
- **Rate Limiting (`express-rate-limit`, `draft-8` headers)**:
  - `globalApiLimiter` on `/api`: **100 requests / 15 minutes** per IP.
  - `authRateLimiter` on `/api/auth`: **15 requests / 15 minutes** per IP.
  - Automatically bypassed when `NODE_ENV === 'test'`.
- **NoSQL Injection Sanitization (`sanitize.js`)**: Recursively strips object keys starting with `$` or containing `.` from `req.body` and `req.params` (compatible with Express 5's read-only `req.query` getter).
- **Zod Validation (`validate.js`)**: Parses `req.params`, `req.query` (redefined via `Object.defineProperty` for Express 5), and `req.body`. Rejects invalid inputs with `400 Validation failed` and field-level error details.

### 4.2 Authentication, RBAC & Token Lifecycle
- **Dual JWT Strategy**:
  - `accessToken`: Signed with `JWT_ACCESS_SECRET` (default `15m`), payload `{ sub: userId, role }`.
  - `refreshToken`: Signed with `JWT_REFRESH_SECRET` (default `90d`), payload `{ sub: userId, jti: crypto.randomUUID() }`.
- **Refresh Token Rotation & Reuse Detection (`auth.service.js`)**:
  - Only the **SHA-256 hash** (`hashToken(refreshToken)`) is stored in `User.refreshTokenHash`.
  - On `POST /api/auth/refresh`, the incoming token hash is compared using `crypto.timingSafeEqual` (`hashesMatch`).
  - If the hash does not match (indicating stolen/replayed token reuse), `user.refreshTokenHash` is immediately cleared (`undefined`) and saved, **revoking the active session** and returning `401 Invalid refresh token or token reuse detected`.
- **Google OAuth + Dev Fallback**:
  - Verifies Google ID tokens via `OAuth2Client.verifyIdToken` against `GOOGLE_CLIENT_ID` (requiring `email_verified !== false`).
  - Isolated development-only fallback: when `NODE_ENV === 'development'` and `GOOGLE_CLIENT_ID` is unset, accepts `DEV_MOCK:<googleId>:<email>`.
- **Role-Based Access Control (`rbac.js`)**:
  - `OWNER` (default) vs `ADMIN` (auto-assigned on signup when `email === env.ADMIN_EMAIL`).
  - `requireRole('ADMIN')` enforces `403 Forbidden` on master catalog mutations (`/api/catalog/master` POST/PATCH) and all `/api/admin/*` endpoints.

### 4.3 Concurrency, Idempotency & ACID Transactions (`sessions.service.js`)
1. **`sessionUuid` Idempotency & `11000` Race Recovery**:
   - Before starting a transaction, `finalizeSession` checks `InventorySession.findOne({ sessionUuid })`. If found for the same store, it returns `{ session, created: false }` (`200 OK`) without re-applying `catalogUpdates`. If owned by a different store, it throws `409 Conflict`.
   - If two concurrent requests pass the initial check simultaneously, the losing transaction hits MongoDB duplicate key error `11000` on `sessionUuid`, rolls back, re-queries the committed session, and returns it with `200 OK`.
2. **MongoDB ACID `withTransaction`**:
   - Wraps `applyCatalogUpdates` (`priceUpdates`, `newProducts`, `linkedBarcodes`), `InventorySession` creation, and `PendingReview` upserts inside `dbSession.withTransaction(...)`. Any failure aborts the entire batch cleanly.
3. **Atomic `PendingReview` Upsert & `11000` Retry**:
   - Uses `PendingReview.findOneAndUpdate` with `upsert: true` and an **aggregation pipeline update (`updatePipeline: true`)**:
     - `$setUnion` merges `storeObjectId` into `submittedByStores` and `suggestedName` into `suggestedNames`.
     - A second `$set` stage computes `submissionCount: { $size: '$submittedByStores' }`, guaranteeing exact unique-store counting even if the same store submits the barcode across multiple sessions.
   - If concurrent stores race to insert the same new `PENDING` barcode and trigger `11000` on the partial unique index, `upsertPendingReviewWithRetry` catches `err.code === 11000` and retries `findOneAndUpdate` once.

---

## 5. Complete API Reference (Flutter Client Contract)

**Base URL:** `http://localhost:5000` (local) / `https://<render-service>.onrender.com` (production)  
**Standard Envelope:**
```json
{
  "success": true,
  "data": {},
  "message": "..."
}
```
**Standard Error Envelope (`400`, `401`, `403`, `404`, `409`, `429`, `500`):**
```json
{
  "success": false,
  "message": "Error description",
  "errors": [{ "field": "path", "message": "issue" }]
}
```

### 5.1 Route Summary Table

| Group | Method & Path | Auth / Role | Success Status | Description |
| :--- | :--- | :--- | :--- | :--- |
| **Health** | `GET /api/health` | Public | `200` | Service health, environment, uptime, timestamp |
| **Auth** | `POST /api/auth/google/signup` | Public | `201` | Register store owner (or `ADMIN` via `ADMIN_EMAIL`) with Google ID token |
| **Auth** | `POST /api/auth/google/login` | Public | `200` | Login existing user with Google ID token (`404` if unregistered) |
| **Auth** | `POST /api/auth/login` | Public | `200` | Login with normalized Egyptian phone + password |
| **Auth** | `POST /api/auth/refresh` | Public | `200` | Rotate access & refresh tokens (with reuse detection) |
| **Auth** | `POST /api/auth/reset-password` | Public | `200` | Reset password after live Google ID token verification |
| **Auth** | `POST /api/auth/logout` | Bearer | `200` | Revoke active refresh token session |
| **Auth** | `GET /api/auth/me` | Bearer | `200` | Fetch authenticated user profile |
| **Master Catalog** | `GET /api/catalog/master` | Bearer | `200` | Paginated search/list of active `MasterProduct` items |
| **Master Catalog** | `POST /api/catalog/master` | Bearer + `ADMIN` | `201` | Create `MasterProduct` (increments `catalogVersion`) |
| **Master Catalog** | `PATCH /api/catalog/master/:id` | Bearer + `ADMIN` | `200` | Update metadata or append barcodes (increments `catalogVersion`) |
| **Store Catalog** | `POST /api/store/sync-master` | Bearer | `200` | Non-destructive delta sync from `MasterProduct` |
| **Store Catalog** | `GET /api/store/products` | Bearer | `200` | List active store products (optional `search`, `category`) |
| **Store Catalog** | `POST /api/store/products` | Bearer | `201` | Create custom store product (accepts `*PricePiasters` or `*PriceEgp`) |
| **Store Catalog** | `PATCH /api/store/products/:id` | Bearer | `200` | Update store product fields/prices or `addBarcodes` |
| **Store Catalog** | `DELETE /api/store/products/:id` | Bearer | `200` | Soft-delete product (`isDeleted: true`, clears `barcodes`) |
| **Sessions** | `POST /api/sessions/finalize` | Bearer | `201` / `200` | Atomic one-shot session finalization (`200` on `sessionUuid` replay) |
| **Sessions** | `GET /api/sessions` | Bearer | `200` | Paginated session history (excludes `items` array) |
| **Sessions** | `GET /api/sessions/:id` | Bearer | `200` | Full frozen session snapshot including `items` |
| **Admin** | `GET /api/admin/pending-reviews` | Bearer + `ADMIN` | `200` | Paginated `PENDING` reviews (`submissionCount DESC, createdAt ASC`) |
| **Admin** | `POST /api/admin/pending-reviews/:id/approve` | Bearer + `ADMIN` | `200` | Approve review (new `MasterProduct` or attach to `targetMasterProductId`) |
| **Admin** | `POST /api/admin/pending-reviews/:id/reject` | Bearer + `ADMIN` | `200` | Mark `PENDING` review as `REJECTED` |
| **Admin** | `POST /api/admin/broadcast-update` | Bearer + `ADMIN` | `200` | Send FCM topic notification to `catalog_updates` |

---

### 5.2 Detailed Payload Contracts by Group

#### Group 1: Health
- **`GET /api/health`**
  - **Response (`200`):**
    ```json
    {
      "success": true,
      "data": {
        "status": "ok",
        "environment": "development",
        "uptime": 12.345,
        "timestamp": "2026-11-26T17:00:00.000Z"
      },
      "message": "Service is healthy"
    }
    ```

#### Group 2: Auth (`/api/auth`)
- **Phone Normalization:** `phone` accepts `+2010...`, `002010...`, `2010...`, spaces/hyphens/parentheses and normalizes to `01[0125][0-9]{8}`.
- **`POST /api/auth/google/signup`** (`201 Created`)
  - **Body:** `{ "idToken": "<google_id_token>", "storeName": "سوبر ماركت الأمل", "phone": "01012345678", "password": "password123" }` (`storeName` ≥ 2 chars, `password` ≥ 6 chars)
  - **Response `data`:** `{ "user": { "_id", "googleId", "email", "phone", "storeName", "role", "lastSyncedCatalogVersion", "isActive", "createdAt", "updatedAt" }, "tokens": { "accessToken", "refreshToken" } }`
- **`POST /api/auth/google/login`** (`200 OK` | `404` if Google account is verified but unregistered)
  - **Body:** `{ "idToken": "<google_id_token>" }`
  - **Response `data`:** `{ "user": { ... }, "tokens": { "accessToken", "refreshToken" } }`
- **`POST /api/auth/login`** (`200 OK`)
  - **Body:** `{ "phone": "01012345678", "password": "password123" }`
  - **Response `data`:** `{ "user": { ... }, "tokens": { "accessToken", "refreshToken" } }`
- **`POST /api/auth/refresh`** (`200 OK` | `401` on invalid/expired/reused token)
  - **Body:** `{ "refreshToken": "<jwt_refresh_token>" }`
  - **Response `data`:** `{ "accessToken": "...", "refreshToken": "..." }`
- **`POST /api/auth/reset-password`** (`200 OK`)
  - **Body:** `{ "idToken": "<google_id_token>", "newPassword": "newPassword456" }` (`newPassword` ≥ 6 chars)
  - **Response `data`:** `{ "user": { ... }, "tokens": { "accessToken", "refreshToken" } }`
- **`POST /api/auth/logout`** (`200 OK`, Bearer required)
  - **Response `data`:** `null`
- **`GET /api/auth/me`** (`200 OK`, Bearer required)
  - **Response `data`:** User object (without `passwordHash`, `refreshTokenHash`, `__v`).

#### Group 3: Master Catalog (`/api/catalog`)
- **`GET /api/catalog/master`** (Bearer required)
  - **Query:** `page` (default `1`), `limit` (default `50`, max `100`), `search` (optional — matches `name` regex, `category` regex, or exact `barcodes`), `category` (optional).
  - **Response `data`:** `{ "items": [MasterProduct...], "pagination": { "page": 1, "limit": 50, "total": 15, "totalPages": 1 } }`
- **`POST /api/catalog/master`** (Bearer + `ADMIN`)
  - **Body:** `{ "name": "نسكافيه جولد 100 جم", "category": "مشروبات", "unit": "علبة", "barcodes": ["7613036271103"] }` (`category` defaults to `'عام'`, `unit` to `'قطعة'`, `barcodes` to `[]`).
  - **Response (`201`):** Created `MasterProduct` with incremented `catalogVersion`. (`409` on barcode conflict).
- **`PATCH /api/catalog/master/:id`** (Bearer + `ADMIN`)
  - **Body (at least 1 required):** `{ "name"?: string, "category"?: string, "unit"?: PRODUCT_UNIT, "isActive"?: boolean, "addBarcodes"?: string[] }`
  - **Response (`200`):** Updated `MasterProduct` with bumped `catalogVersion`.

#### Group 4: Store Catalog & Non-Destructive Sync (`/api/store`)
- **`POST /api/store/sync-master`** (Bearer required)
  - **Sync Rules:**
    1. Queries active `MasterProduct` documents with `catalogVersion > user.lastSyncedCatalogVersion`.
    2. If a `StoreProduct` linked to `masterProductId` is `isDeleted: true`, **skips** it permanently.
    3. If linked & active, preserves merchant `name`, `category`, `unit`, and prices; appends only non-conflicting new barcodes.
    4. If unlinked, skips if all master barcodes conflict with existing active store products; otherwise inserts with `costPricePiasters: 0`, `sellingPricePiasters: null`, and non-conflicting barcodes.
    5. Advances `user.lastSyncedCatalogVersion` to the latest version.
  - **Response (`200`):** `{ "products": [StoreProduct...], "summary": { "addedCount": 3, "updatedBarcodesCount": 1, "catalogVersion": 6 } }`
- **`GET /api/store/products`** (Bearer required)
  - **Query:** `search` (optional), `category` (optional).
  - **Response (`200`):** Array of active (`isDeleted: false`) `StoreProduct` documents sorted by `name ASC, _id ASC`.
- **`POST /api/store/products`** (Bearer required)
  - **Body:** `{ "name": string, "category"?: string, "unit"?: PRODUCT_UNIT, "barcodes"?: string[], "costPricePiasters"?: int, "costPriceEgp"?: number|string, "sellingPricePiasters"?: int|null, "sellingPriceEgp"?: number|string|null }`
  - **Rule:** Cannot supply both `*PriceEgp` and `*PricePiasters` for the same price field.
  - **Response (`201`):** Created `StoreProduct` with canonical `*PricePiasters`.
- **`PATCH /api/store/products/:id`** (Bearer required)
  - **Body (at least 1 required):** `name`, `category`, `unit`, `costPricePiasters`/`costPriceEgp`, `sellingPricePiasters`/`sellingPriceEgp`, `addBarcodes`.
  - **Response (`200`):** Updated `StoreProduct`.
- **`DELETE /api/store/products/:id`** (Bearer required)
  - **Response (`200`):** Soft-deleted `StoreProduct` (`isDeleted: true`, `barcodes: []`).

#### Group 5: Inventory Sessions (`/api/sessions`)
- **`POST /api/sessions/finalize`** (Bearer required)
  - **Body:**
    ```json
    {
      "sessionUuid": "550e8400-e29b-41d4-a716-446655440001",
      "name": "جرد شهر نوفمبر 2026",
      "startedAt": "2026-11-26T10:00:00.000Z",
      "items": [
        {
          "storeProductId": "<ObjectId>",
          "name": "جبنة عبور لاند",
          "category": "ألبان",
          "unit": "كيلو",
          "barcodes": ["622100000001"],
          "quantity": 0.250,
          "costPricePiasters": 1050,
          "sellingPricePiasters": 1450
        },
        {
          "tempId": "tmp-new-01",
          "name": "منتج جديد",
          "unit": "قطعة",
          "barcodes": ["622999999001"],
          "quantity": 3,
          "costPricePiasters": 500,
          "sellingPricePiasters": 700
        }
      ],
      "catalogUpdates": {
        "priceUpdates": [{ "storeProductId": "<ObjectId>", "costPricePiasters": 1050, "sellingPricePiasters": 1450 }],
        "newProducts": [{ "tempId": "tmp-new-01", "name": "منتج جديد", "unit": "قطعة", "barcodes": ["622999999001"], "costPricePiasters": 500, "sellingPricePiasters": 700 }],
        "linkedBarcodes": [{ "storeProductId": "<ObjectId>", "barcodes": ["622100000099"] }]
      }
    }
    ```
  - **Notes:** Each item requires `storeProductId` or `tempId` (resolved from `catalogUpdates.newProducts`). `linkedBarcodes` accepts `barcodes: string[]` and/or `barcode: string`. Unknown barcodes from `newProducts` and `linkedBarcodes` (not in `MasterProduct` and not pre-existing on master-linked store products) are automatically queued in `PendingReview`.
  - **Response:** `201 Created` (first finalization) or `200 OK` (idempotent replay) with full `InventorySession` document.
- **`GET /api/sessions`** (Bearer required)
  - **Query:** `page` (default `1`), `limit` (default `20`, max `100`).
  - **Response (`200`):** `{ "items": [InventorySessionWithoutItems...], "pagination": { "page", "limit", "total", "totalPages" } }`
- **`GET /api/sessions/:id`** (Bearer required)
  - **Response (`200`):** Full `InventorySession` document including `items` (`404` if not found or owned by another store).

#### Group 6: Admin Reviews & FCM Broadcast (`/api/admin`, all Bearer + `ADMIN`)
- **`GET /api/admin/pending-reviews`**
  - **Query:** `page` (default `1`), `limit` (default `50`, max `100`).
  - **Response (`200`):** Paginated `PENDING` reviews sorted by `submissionCount DESC, createdAt ASC, _id ASC`.
- **`POST /api/admin/pending-reviews/:id/approve`**
  - **Body (Mode A — Create New MasterProduct):** `{ "name": "منتج معتمد جديد", "category"?: string, "unit"?: PRODUCT_UNIT }`
  - **Body (Mode B — Attach Barcode to Existing MasterProduct):** `{ "targetMasterProductId": "<ObjectId>" }` (cannot be combined with `name`/`category`/`unit`).
  - **Response (`200`):** `{ "review": PendingReview, "masterProduct": MasterProduct }`
- **`POST /api/admin/pending-reviews/:id/reject`**
  - **Response (`200`):** Updated `PendingReview` with `status: "REJECTED"`.
- **`POST /api/admin/broadcast-update`**
  - **Body:** `{ "title"?: string (default "Catalog Updated"), "body"?: string, "catalogVersion"?: positive int }`
  - **FCM Payload:** Sends to topic `'catalog_updates'` with `notification: { title, body }` and `data: { type: "CATALOG_UPDATE", catalogVersion: "<string>" }`.
  - **Non-Production Fallback:** If Firebase credentials are missing and `NODE_ENV !== 'production'`, logs and returns `{ "simulated": true, "topic": "catalog_updates", "catalogVersion": <int>, "messageId": null }`. In `production`, missing credentials throw `500`.

---

## 6. Verification, Tooling & Deployment Readiness

### 6.1 Automated Test Suite Inventory (22 Test Cases Across 4 Files)
Configured via `"test": "node --test tests/*.test.js"` using in-memory Mongoose model mocks and live ephemeral HTTP servers (`app.listen(0)`):
1. [`tests/auth.dev-fallback.test.js`](file:///e:/inventory-app-backend/tests/auth.dev-fallback.test.js) (**2 tests**): `DEV_MOCK:<googleId>:<email>` parsing and malformed token rejection (`401`).
2. [`tests/auth.test.js`](file:///e:/inventory-app-backend/tests/auth.test.js) (**10 tests**): `ADMIN_EMAIL` normalization, Egyptian phone normalization, Zod rejections, `auth` (`401`) & `requireRole` (`403`), `ADMIN` bootstrap role assignment, unregistered Google login (`404`), refresh token reuse detection, and full HTTP auth lifecycle (confirming rate limiter bypass in `test` mode).
3. [`tests/catalog-store.test.js`](file:///e:/inventory-app-backend/tests/catalog-store.test.js) (**5 tests**): `StoreProduct` partial unique index definition, integer piaster validation, `ADMIN` RBAC & `catalogVersion` increments, EGP-to-piaster conversion, cross-store barcode isolation, loose products, soft-delete barcode release, and non-destructive incremental sync.
4. [`tests/sessions-admin.test.js`](file:///e:/inventory-app-backend/tests/sessions-admin.test.js) (**5 tests**): `>1MB` (1,200+ items) payload acceptance under `5mb` limit, fractional quantity (`0.250`) × integer piaster rounding, ACID `catalogUpdates`, `sessionUuid` idempotency + `11000` race recovery, `PendingReview` cross-store deduplication + `11000` retry, session history projection (`-items`), and Admin review approval/rejection + simulated FCM broadcast.

*(Note: Per task instructions, tests were not executed during this inspection.)*

### 6.2 Idempotent Seeding Script (`npm run seed`)
- **Script:** [`src/scripts/seedMasterCatalog.js`](file:///e:/inventory-app-backend/src/scripts/seedMasterCatalog.js)
- **Default Dataset:** [`data/master-catalog.sample.json`](file:///e:/inventory-app-backend/data/master-catalog.sample.json) (15 Egyptian retail products including multi-barcode items like `شيبسي عائلي` and loose `كيلو` items like `سكر أبيض سايب`).
- **Safety Guarantees:** Validates all entries with Zod, detects duplicate barcodes within the input JSON before connecting to MongoDB, skips existing barcoded items (`barcodes: { $in: entry.barcodes }`) and existing loose items by name, and assigns incremental `catalogVersion` values.

### 6.3 Postman Collection
- **File:** [`docs/Inventory_App.postman_collection.json`](file:///e:/inventory-app-backend/docs/Inventory_App.postman_collection.json)
- Covers all 6 route groups (`Health`, `Auth`, `Master Catalog`, `Store Catalog & Sync`, `Inventory Sessions`, `Admin Reviews & Broadcast`) with collection variables (`baseUrl`, `accessToken`, `refreshToken`, `sessionUuid`, `masterProductId`, `storeProductId`, `sessionId`, `reviewId`) and automated test/pre-request scripts to persist tokens and IDs across requests.

### 6.4 Live MongoDB Atlas & Firebase FCM Verification Status
- **MongoDB Atlas / Transactions:** The codebase implements Mongoose connection lifecycle listeners (`src/config/db.js`), partial unique indexes, and `mongoose.startSession()` + `withTransaction` (`src/modules/sessions/sessions.service.js`). **Important:** Multi-document ACID transactions (`withTransaction`) require a MongoDB replica set (standard on MongoDB Atlas M0+ clusters, or a local replica set; standalone local `mongod` instances without `--replSet` do not support transactions). Live Atlas connectivity is configured at runtime via `MONGODB_URI` and was not exercised during this static inspection.
- **Firebase FCM:** Implemented via modular `firebase-admin/app` + `firebase-admin/messaging` (`src/config/firebase.js`, `src/modules/admin/admin.service.js`). When `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, and `FIREBASE_PRIVATE_KEY` are absent in `development`/`test`, broadcasts safely simulate and log; in `production`, missing credentials throw `500`. Live FCM delivery requires valid service account credentials and was not exercised during this static inspection.

### 6.5 Render.com Production Environment Checklist
Before deploying to Render.com (Web Service: Build Command `npm install`, Start Command `npm start`):
1. **Runtime & Process:**
   - [ ] Set `NODE_ENV=production`
   - [ ] Allow Render's injected `PORT` (or set `PORT=5000` if required; `env.js` defaults to `5000` and coerces integer).
   - [ ] Set `CORS_ORIGIN` to explicit frontend/admin origin(s) (comma-separated) rather than `*` if browser/web admin clients are used.
2. **Database (MongoDB Atlas):**
   - [ ] Set `MONGODB_URI` to an Atlas SRV connection string (replica set enabled for `withTransaction` support).
   - [ ] Whitelist Render outbound IPs (or `0.0.0.0/0` with strong credentials) in Atlas Network Access.
   - [ ] Run `npm run seed` once against production/staging to populate initial `MasterProduct` catalog and ensure indexes are built.
3. **Authentication & Secrets:**
   - [ ] Generate cryptographically strong, distinct secrets for `JWT_ACCESS_SECRET` and `JWT_REFRESH_SECRET`.
   - [ ] Set `JWT_ACCESS_EXPIRES_IN=15m` and `JWT_REFRESH_EXPIRES_IN=90d` (or desired TTLs).
   - [ ] Set `GOOGLE_CLIENT_ID` (mandatory in production — `DEV_MOCK:` is disabled when `NODE_ENV=production`).
   - [ ] Set `ADMIN_EMAIL` (lowercase/trimmed automatically) before the admin account signs up.
4. **Firebase Admin (FCM):**
   - [ ] Set `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, and `FIREBASE_PRIVATE_KEY` (escaped `\n` newlines are automatically converted by `env.js`). Required in `production` for `/api/admin/broadcast-update`.
5. **Health & Monitoring:**
   - [ ] Configure Render Health Check Path to `/api/health` (expects HTTP `200`).
