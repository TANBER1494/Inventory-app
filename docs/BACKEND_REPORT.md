# Inventory App Backend — Comprehensive Technical Report & API Contract

**Document Version:** 1.1.0  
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
- **Models (`*.model.js`)**: Mongoose schemas, validators, hooks/setters, serialization transforms, TTL indexes, and partial unique indexes.
- **Validation (`*.validation.js`)**: Zod schemas validating `req.params`, `req.query`, and `req.body` before controllers execute.

### 1.2 Core Technology Stack

| Layer / Concern | Technology / Package | Version (`package.json`) | Purpose in Codebase |
| :--- | :--- | :--- | :--- |
| **Web Framework** | `express` | `^5.3.0` | HTTP routing, JSON/URL-encoded body parsing (`5mb` limit), Express 5 async compatibility |
| **Database & ODM** | `mongoose` (MongoDB Atlas / MongoDB) | `^9.13.1` | Schema enforcement, partial unique & TTL indexes, ACID `withTransaction` |
| **Schema Validation** | `zod` | `^4.6.7` | Environment variable validation (`src/config/env.js`) & request validation (`validate` middleware) |
| **Authentication** | `jsonwebtoken`, `bcryptjs`, `google-auth-library` | `^9.0.3`, `^3.0.3`, `^11.3.4` | Dual JWT (`accessToken` + `refreshToken`, `HS256`, `iss`/`aud`/`typ`), bcrypt (12 salt rounds), Google ID token verification |
| **Push Notifications** | `firebase-admin` | `^14.5.1` | Modular Firebase Admin Messaging (`getMessaging`) for `catalog_updates` FCM topic broadcast |
| **Security & Middleware** | `helmet`, `cors`, `express-rate-limit`, `morgan` | `^8.3.0`, `^2.8.6`, `^8.7.5`, `^1.12.1` | Security headers, CORS origin filtering, IP + per-user rate limiting, `X-Request-Id` correlation & HTTP logging |
| **Environment & Dev** | `dotenv`, `nodemon` | `^18.0.10`, `^3.1.14` | `.env` loading and local development hot-reload |
| **Testing** | Built-in `node --test`, `mongodb-memory-server` | Node Native / `^11.4.0` | Unit, HTTP integration, hardening, and real 1-node MongoDB Replica Set ACID/index integration tests |

---

## 2. Project Directory Structure

```text
e:\inventory-app-backend\
├── .env.example                              # Environment variable template (Server, DB, dual 32+ char JWT secrets, Google, Admin, Firebase)
├── GEMINI.md                                 # Project architectural & financial precision rules
├── package.json                              # ESM manifest ("type": "module"), scripts (start, dev, seed, test)
├── data/
│   └── master-catalog.sample.json            # 15 sample Egyptian retail products (Arabic names, multi-barcode & loose items)
├── docs/
│   ├── BACKEND_REPORT.md                     # This technical report & Flutter API contract
│   └── Inventory_App.postman_collection.json # Postman v2.1 collection covering all 6 route groups + auto-token & contract test scripts
├── src/
│   ├── app.js                                # Express app: trust proxy, requestId, Helmet, CORS, Morgan, 5MB parsers, sanitize, /api/health, rate limiters, routes, 404, errorHandler
│   ├── server.js                             # HTTP server bootstrap, MongoDB connection, graceful SIGTERM/SIGINT & uncaught error handlers
│   ├── config/
│   │   ├── db.js                             # Mongoose connectDB/disconnectDB + runtime error/disconnected/reconnected listeners
│   │   ├── env.js                            # Zod-validated, frozen env config (enforces >=32 char distinct JWT secrets & non-wildcard CORS in production)
│   │   └── firebase.js                       # Lazy Firebase Admin initialization (isFirebaseConfigured, getFirebaseMessaging)
│   ├── modules/
│   │   ├── admin/
│   │   │   ├── admin.controller.js           # Pending review list/approve/reject & FCM broadcast controllers
│   │   │   ├── admin.routes.js               # /api/admin/* routes (all guarded by auth + requireRole('ADMIN'))
│   │   │   ├── admin.service.js              # Transactional review approval, guarded rejection with audit fields, FCM topic broadcast
│   │   │   ├── admin.validation.js           # Zod schemas for review actions (including optional reason on /reject) & broadcast payload
│   │   │   └── pendingReview.model.js        # PendingReview schema + audit fields + partial unique index on { barcode: 1 } where status: 'PENDING'
│   │   ├── auth/
│   │   │   ├── auth.controller.js            # Google signup/login, phone login, refresh, reset-password, single/all-device logout, me
│   │   │   ├── auth.routes.js                # /api/auth/* routes
│   │   │   ├── auth.service.js               # Google OAuth (+ DEV_MOCK), bcrypt, multi-device RefreshSession rotation & family reuse detection
│   │   │   ├── auth.validation.js            # Egyptian phone normalization (01[0125]xxxxxxxx) & auth Zod schemas (including optional logout refreshToken)
│   │   │   ├── refreshSession.model.js       # RefreshSession schema (jti, familyId, userId, expiresAt TTL index, revokedAt, userAgent)
│   │   │   └── user.model.js                 # User schema + toJSON/toObject stripSensitiveFields transform
│   │   ├── catalog/
│   │   │   ├── catalog.controller.js         # Master catalog CRUD/search controllers
│   │   │   ├── catalog.routes.js             # /api/catalog/master routes (POST/PATCH ADMIN-only, GET authenticated)
│   │   │   ├── catalog.service.js            # Atomic Counter version allocation (reserveCatalogVersions, getNextCatalogVersion), barcode conflict checks, paginated search
│   │   │   ├── catalog.validation.js         # Zod schemas for master product creation/update/listing
│   │   │   ├── counter.model.js              # Atomic sequence Counter schema (_id: 'catalogVersion', seq)
│   │   │   └── masterProduct.model.js        # MasterProduct schema + partial unique index on { barcodes: 1 }
│   │   ├── sessions/
│   │   │   ├── inventorySession.model.js     # InventorySession & embedded sessionItemSchema (integer piasters, signed profit/loss, 3-decimal quantity)
│   │   │   ├── sessions.controller.js        # Finalize (201/200), list, and getById controllers
│   │   │   ├── sessions.routes.js            # /api/sessions/* routes (auth-protected)
│   │   │   ├── sessions.service.js           # Atomic withTransaction finalization, DB-authoritative pricing, bounded whole-tx retry, sessionUuid idempotency, PendingReview upsert
│   │   │   └── sessions.validation.js        # Zod schemas for slim items[] + catalogUpdates (rejects client-supplied _id/storeProductId on newProducts)
│   │   └── store/
│   │       ├── store.controller.js           # Sync master & paginated store product CRUD controllers
│   │       ├── store.routes.js               # /api/store/* routes (auth-protected)
│   │       ├── store.service.js              # Non-destructive incremental sync (with deactivatedMasterProductIds & bulkWrite 11000 handling) + paginated CRUD + soft delete
│   │       ├── store.validation.js           # Zod schemas supporting EGP-to-piaster conversion, pagination, and updatedAfter ISO datetime filtering
│   │       └── storeProduct.model.js         # StoreProduct schema + partial unique indexes on { storeId, barcodes } & { storeId, masterProductId } + list index
│   ├── scripts/
│   │   └── seedMasterCatalog.js              # Idempotent CLI seeder (`npm run seed`) with Zod validation & single-batch atomic catalogVersion reservation
│   └── shared/
│       ├── middlewares/
│       │   ├── auth.js                       # Bearer JWT verification + active User lookup + per-user rate limiter -> attaches req.user
│       │   ├── errorHandler.js               # Global error normalizer (ApiError, ZodError, Mongoose ValidationError/CastError/11000, JWT)
│       │   ├── rbac.js                       # requireRole(...allowedRoles) -> 403 Forbidden
│       │   ├── requestId.js                  # Propagates safe X-Request-Id or generates UUID, attaches req.id and echoes header
│       │   ├── sanitize.js                   # Recursive NoSQL injection stripper (removes keys starting with '$' or containing '.')
│       │   └── validate.js                   # Zod middleware for params/query/body (handles Express 5 read-only req.query)
│       └── utils/
│           ├── ApiError.js                   # Operational HTTP error class
│           ├── asyncHandler.js               # Async Express wrapper forwarding rejections to next()
│           ├── jwt.js                        # HS256 JWT sign/verify enforcing iss, aud, and typ ('access' | 'refresh')
│           ├── money.js                      # egpToPiasters() (exact decimal half-up parsing) & piastersToEgp() integer-safe currency helpers
│           ├── product.js                    # PRODUCT_UNITS enum, normalizeBarcodes(), escapeRegex()
│           └── validation.js                 # Shared Zod schemas: objectIdSchema, productUnitSchema, barcodesSchema
└── tests/
    ├── auth.dev-fallback.test.js             # DEV_MOCK Google token parsing & rejection
    ├── auth.test.js                          # Auth validation, RBAC, multi-device RefreshSession rotation/reuse/single-device logout, full HTTP lifecycle
    ├── catalog-store.test.js                 # Partial unique indexes, integer piasters, atomic Counter, Master/Store CRUD, pagination/updatedAfter, non-destructive sync
    ├── hardening.test.js                     # Exact decimal egpToPiasters, JWT claims/alg enforcement, env validation, /api/health 503 & X-Request-Id
    ├── sessions-admin.test.js                # 5MB payload, DB-authoritative pricing, signed profit/loss, ACID finalization, whole-tx retry, Admin transactional approval/rejection & FCM
    └── integration.replica-set.test.js       # Real MongoMemoryReplSet (1-node replica set) tests for concurrent 11000 races, bulkWrite idempotency, DB pricing/loss, and ACID rollback
```

---

## 3. Database Models, Indexes & Integrity Rules

### 3.1 Financial & Domain Precision Rules
- **Integer Piasters Only (`القرش`)**: All monetary fields (`costPricePiasters`, `sellingPricePiasters`, `lineTotalCostPiasters`, `totalCostPiasters`) are stored and computed strictly as non-negative **safe integers** (`Number.isSafeInteger(v) && v >= 0`). `totalExpectedProfitPiasters` is a **signed safe integer** (or `null` when no item has a selling price) so losses when selling below cost are recorded accurately as negative values. Floating-point prices are rejected at both the Zod validation layer and Mongoose schema validators.
  - Conversion helpers in `src/shared/utils/money.js`: `egpToPiasters(amount)` parses exact decimal digits (string or finite number) and rounds half-up without IEEE-754 float drift (e.g., `1.005` → `101`); `piastersToEgp(piasters)` converts back to 2-decimal EGP.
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
  - `lastSyncedCatalogVersion` (`Number`, default `0`)
  - `isActive` (`Boolean`, default `true`)
  - `timestamps: true` (`createdAt`, `updatedAt`)
- **Serialization Integrity:** `toJSON` and `toObject` transforms strip `passwordHash`, any legacy `refreshTokenHash`, and `__v`.

#### 2. `RefreshSession` (`src/modules/auth/refreshSession.model.js`)
Tracks per-device refresh token sessions for multi-device authentication, atomic rotation, and family-scoped reuse detection.
- **Fields:**
  - `jti` (`String`, required, unique, trimmed — JWT ID of the issued refresh token)
  - `familyId` (`String`, required, trimmed, indexed, default UUID — groups rotations for a single device login chain)
  - `userId` (`ObjectId` ref `'User'`, required, indexed)
  - `expiresAt` (`Date`, required — matches refresh JWT `exp`)
  - `revokedAt` (`Date | null`, default `null` — stamped on rotation, reuse revocation, password reset, or logout)
  - `userAgent` (`String | null`, default `null`, trimmed & truncated to 512 chars)
  - `timestamps: true`
- **Indexes:**
  - Unique index on `{ jti: 1 }`.
  - **MongoDB TTL Index:** `{ expiresAt: 1 }` with `{ expireAfterSeconds: 0 }` automatically purges expired sessions.

#### 3. `Counter` (`src/modules/catalog/counter.model.js`)
Atomic monotonic sequence generator for `catalogVersion` (eliminating race conditions from `sort({ catalogVersion: -1 })` queries).
- **Fields:**
  - `_id` (`String`, required — `'catalogVersion'`)
  - `seq` (`Number`, required, default `0`)
- **Behavior (`src/modules/catalog/catalog.service.js`):**
  - `reserveCatalogVersions(count, { session })` atomically increments `seq` via `Counter.findOneAndUpdate({ _id: 'catalogVersion' }, { $inc: { seq: count } })`, participating in an active MongoDB transaction when `session` is passed. On first use, it initializes `seq` from any pre-existing `MasterProduct.catalogVersion` so existing databases never collide.
  - Used by `createMasterProduct`, `updateMasterProduct`, `approvePendingReview` (inside its transaction), and `seedMasterCatalog.js` (single batch reservation).

#### 4. `MasterProduct` (`src/modules/catalog/masterProduct.model.js`)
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

#### 5. `StoreProduct` (`src/modules/store/storeProduct.model.js`)
Merchant-specific catalog item (either linked to a `MasterProduct` via `masterProductId` or custom with `masterProductId: null`).
- **Fields:**
  - `storeId` (`ObjectId` ref `'User'`, required)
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
  - **Per-Store Master Link Partial Unique Index:** `{ storeId: 1, masterProductId: 1 }` with `{ unique: true, partialFilterExpression: { masterProductId: { $type: 'objectId' } } }` — guarantees zero duplicate master-linked products under concurrent `sync-master` calls.
  - **Sorted Pagination Index:** `{ storeId: 1, isDeleted: 1, name: 1 }` for fast paginated listing.
  - **Cross-Store Isolation:** Different stores can hold identical barcodes independently.
  - **Soft Delete (`DELETE /api/store/products/:id`):** Sets `isDeleted = true` and clears `barcodes = []`. This immediately frees the barcodes for reuse in new products within the same store, while retaining `masterProductId` so future `sync-master` calls **never** resurrect a deleted master-linked product.

#### 6. `InventorySession` (`src/modules/sessions/inventorySession.model.js`)
Immutable historical snapshot of a completed stocktake (`جرد`).
- **Fields:**
  - `sessionUuid` (`String`, required, unique, trimmed) — client-generated UUID for strict idempotency.
  - `storeId` (`ObjectId` ref `'User'`, required)
  - `name` (`String`, required, trimmed)
  - `status` (`String`, enum `['COMPLETED']`, default `'COMPLETED'`)
  - `startedAt` (`Date`, required)
  - `completedAt` (`Date`, default `Date.now`)
  - `items` (`[sessionItemSchema]`, required, min length 1) — frozen snapshot populated strictly from DB `StoreProduct` documents: `storeProductId`, `name`, `category`, `unit`, `barcodes`, `quantity` (positive, ≤3 decimals), `costPricePiasters`, `sellingPricePiasters`, `lineTotalCostPiasters` (server-computed `Math.round(quantity * costPricePiasters)`).
  - `totalItemsCount` (`Number`, required, non-negative integer)
  - `totalCostPiasters` (`Number`, required, non-negative integer)
  - `totalExpectedProfitPiasters` (`Number | null`, default `null` — `null` if no item has a selling price; otherwise signed integer `sum(Math.round(quantity * (sellingPricePiasters - costPricePiasters)))`, recording negative values on expected losses).
  - `timestamps: true`
- **Compound Index:** `{ storeId: 1, completedAt: -1 }` for fast paginated history listing.

#### 7. `PendingReview` (`src/modules/admin/pendingReview.model.js`)
Crowdsourced queue of unknown barcodes discovered by stores during inventory finalization.
- **Fields:**
  - `barcode` (`String`, required, trimmed)
  - `suggestedNames` (`[String]`, default `[]` — deduplicated set of merchant-entered names)
  - `unit` (`String`, enum `PRODUCT_UNITS`, default `'قطعة'`)
  - `category` (`String`, default `'عام'`, trimmed)
  - `submittedByStores` (`[ObjectId]` ref `'User'`, default `[]`)
  - `submissionCount` (`Number`, default `1`, min `1` — always equals `$size: '$submittedByStores'`)
  - `status` (`String`, enum `['PENDING', 'APPROVED', 'REJECTED']`, default `'PENDING'`, indexed)
  - `resolvedMasterProductId` (`ObjectId` ref `'MasterProduct'`, default `null`)
  - `reviewedBy` (`ObjectId` ref `'User'`, default `null` — audit trail of resolving admin)
  - `reviewedAt` (`Date | null`, default `null` — resolution timestamp)
  - `rejectionReason` (`String | null`, trim, maxlength `300`, default `null` — optional reason on rejection)
  - `timestamps: true`
- **Index:** Partial unique index `{ barcode: 1 }` with `{ unique: true, partialFilterExpression: { status: 'PENDING' } }`, ensuring at most one active `PENDING` review exists per unknown barcode.

---

## 4. Security, Concurrency & Fault-Tolerance Architecture

### 4.1 HTTP, Request Tracing & Input Security (`src/app.js`, `src/shared/middlewares/`)
- **Proxy & Request Correlation**: `app.set('trust proxy', 1)` and `requestId` middleware echo safe inbound `X-Request-Id` headers (or generate a UUID) on `req.id` and the `X-Request-Id` response header; production `morgan` logs include `:id`.
- **Helmet (`helmet()`)**: Sets hardened HTTP response headers.
- **CORS (`cors({ origin: corsOrigin, credentials: corsOrigin !== '*' })`)**: Supports comma-separated origin allowlists via `CORS_ORIGIN`. Credentials are never combined with wildcard `*`, and `src/config/env.js` rejects `CORS_ORIGIN=*` when `NODE_ENV=production`.
- **Body Limits**: `express.json({ limit: '5mb' })` and `express.urlencoded({ extended: true, limit: '5mb' })` to accommodate large offline-first inventory session payloads (1,200+ items).
- **Two-Tier Rate Limiting (`express-rate-limit`, `draft-8` headers)**:
  - `globalApiLimiter` on `/api`: **300 requests / 15 minutes** per IP (automatically skipped for requests carrying a valid signed Bearer access token so authenticated users do not share an IP bucket).
  - `authenticatedUserLimiter` inside `auth` middleware: **300 requests / 15 minutes** keyed per `user:<req.user._id>`.
  - `authRateLimiter` on `/api/auth`: **15 requests / 15 minutes** per IP.
  - All rate limiters are bypassed when `NODE_ENV === 'test'`.
- **NoSQL Injection Sanitization (`sanitize.js`)**: Recursively strips object keys starting with `$` or containing `.` from `req.body` and `req.params` (compatible with Express 5's read-only `req.query` getter).
- **Zod Validation (`validate.js`)**: Parses `req.params`, `req.query` (redefined via `Object.defineProperty` for Express 5), and `req.body`. Rejects invalid inputs with `400 Validation failed` and field-level error details.

### 4.2 Authentication, Multi-Device Sessions & RBAC (`src/shared/utils/jwt.js`, `auth.service.js`)
- **Hardened Dual JWT Strategy**:
  - `accessToken`: Signed with `JWT_ACCESS_SECRET` (≥32 chars, default `15m`), `HS256`, `iss: 'inventory-app-backend'`, `aud: 'inventory-app'`, payload `{ sub: userId, role, typ: 'access' }`.
  - `refreshToken`: Signed with a **distinct** `JWT_REFRESH_SECRET` (≥32 chars, default `90d`), `HS256`, `iss: 'inventory-app-backend'`, `aud: 'inventory-app'`, payload `{ sub: userId, jti: crypto.randomUUID(), typ: 'refresh' }`.
- **Multi-Device `RefreshSession` Rotation & Family Reuse Detection**:
  - Every signup/login opens a new `RefreshSession` document with its own `jti`, `familyId`, `expiresAt`, and `userAgent`. Multiple devices can remain logged in concurrently.
  - On `POST /api/auth/refresh`, the active session matching `jti` is atomically marked `revokedAt = now` (`findOneAndUpdate({ _id, revokedAt: null }, ...)`) and a successor session is created in the same `familyId`.
  - If an already-revoked refresh token is presented (token replay/theft), all active sessions in **that `familyId` only** are revoked and `401 Invalid refresh token or token reuse detected` is returned—without logging out the user's other active devices.
- **Single-Device vs. All-Device Logout (`POST /api/auth/logout`)**:
  - Passing `{ "refreshToken": "<token>" }` revokes only that device's `RefreshSession` (verifying `payload.sub === req.user._id`).
  - Omitting the body revokes **all** active `RefreshSession` documents for the user.
  - `POST /api/auth/reset-password` revokes all prior active `RefreshSession` documents and issues a fresh session.
- **Google OAuth + Dev Fallback**:
  - Verifies Google ID tokens via `OAuth2Client.verifyIdToken` against `GOOGLE_CLIENT_ID` (requiring `email_verified !== false`).
  - Isolated development-only fallback: when `NODE_ENV === 'development'` and `GOOGLE_CLIENT_ID` is unset, accepts `DEV_MOCK:<googleId>:<email>`.
- **Role-Based Access Control (`rbac.js`)**:
  - `OWNER` (default) vs `ADMIN` (auto-assigned on signup when `email === env.ADMIN_EMAIL`).
  - `requireRole('ADMIN')` enforces `403 Forbidden` on master catalog mutations (`/api/catalog/master` POST/PATCH) and all `/api/admin/*` endpoints.

### 4.3 Concurrency, Idempotency & ACID Transactions
1. **Session Finalization (`sessions.service.js`)**:
   - **`sessionUuid` Idempotency:** Checks `InventorySession.findOne({ sessionUuid })` before starting a transaction (returning `200 OK` for same-store replay or `409 Conflict` if owned by another store).
   - **MongoDB ACID `withTransaction`:** Wraps `applyCatalogUpdates` (`priceUpdates`, `newProducts`, `linkedBarcodes`), ownership-checked `StoreProduct` reads, DB-authoritative snapshot calculation, `InventorySession` persistence, and `PendingReview` aggregation-pipeline upserts (`$setUnion` + `$size`) in one atomic transaction.
   - **Whole-Transaction Bounded Retry:** Because a write error (e.g., `11000` on the `PendingReview` partial unique index or `112 WriteConflict` / `TransientTransactionError`) aborts the active transaction, `finalizeSession` retries the entire transaction up to **3 attempts** with jittered backoff (`25ms * attempt + 0..49ms`), re-checking `sessionUuid` idempotency before each retry.
2. **Concurrent Store Sync (`store.service.js`)**:
   - Uses `StoreProduct.bulkWrite(bulkOps, { ordered: false })` backed by the `{ storeId: 1, masterProductId: 1 }` and `{ storeId: 1, barcodes: 1 }` partial unique indexes. Duplicate-key `11000` write errors from concurrent syncs are absorbed idempotently and subtracted from `addedCount` / `updatedBarcodesCount` so zero duplicate `StoreProduct` documents are created.
3. **Admin Review Approval & Rejection (`admin.service.js`)**:
   - `approvePendingReview` wraps `MasterProduct` creation/update, atomic `Counter` `catalogVersion` increment, and `PendingReview` status + audit field update (`reviewedBy`, `reviewedAt`, `resolvedMasterProductId`) inside a single `dbSession.withTransaction(...)`, guarded by `review.$where = { status: 'PENDING' }` (`409` on concurrent resolution). Any mid-transaction failure rolls back all three collections cleanly.
   - `rejectPendingReview` similarly guards with `review.$where = { status: 'PENDING' }` and records `reviewedBy`, `reviewedAt`, and optional `rejectionReason`.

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
**Standard Error Envelope (`400`, `401`, `403`, `404`, `409`, `429`, `500`, `503`):**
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
| **Health** | `GET /api/health` | Public | `200` / `503` | Service & MongoDB connection health (`503` when DB disconnected) |
| **Auth** | `POST /api/auth/google/signup` | Public | `201` | Register store owner (or `ADMIN` via `ADMIN_EMAIL`) with Google ID token |
| **Auth** | `POST /api/auth/google/login` | Public | `200` | Login existing user with Google ID token (`404` if unregistered) |
| **Auth** | `POST /api/auth/login` | Public | `200` | Login with normalized Egyptian phone + password |
| **Auth** | `POST /api/auth/refresh` | Public | `200` | Rotate device `RefreshSession` (with family-scoped reuse detection) |
| **Auth** | `POST /api/auth/reset-password` | Public | `200` | Reset password via Google ID token & revoke previous sessions |
| **Auth** | `POST /api/auth/logout` | Bearer | `200` | Revoke one device (`{ refreshToken }`) or all active sessions (empty body) |
| **Auth** | `GET /api/auth/me` | Bearer | `200` | Fetch authenticated user profile |
| **Master Catalog** | `GET /api/catalog/master` | Bearer | `200` | Paginated search/list of active `MasterProduct` items |
| **Master Catalog** | `POST /api/catalog/master` | Bearer + `ADMIN` | `201` | Create `MasterProduct` (atomic `Counter` `catalogVersion`) |
| **Master Catalog** | `PATCH /api/catalog/master/:id` | Bearer + `ADMIN` | `200` | Update metadata, `isActive`, or append barcodes (atomic `catalogVersion`) |
| **Store Catalog** | `POST /api/store/sync-master` | Bearer | `200` | Non-destructive delta sync from `MasterProduct` (+ `deactivatedMasterProductIds`) |
| **Store Catalog** | `GET /api/store/products` | Bearer | `200` | Paginated active store products (`page`, `limit`, `search`, `category`, `updatedAfter`) |
| **Store Catalog** | `POST /api/store/products` | Bearer | `201` | Create custom store product (accepts `*PricePiasters` or `*PriceEgp`) |
| **Store Catalog** | `PATCH /api/store/products/:id` | Bearer | `200` | Update store product fields/prices or `addBarcodes` |
| **Store Catalog** | `DELETE /api/store/products/:id` | Bearer | `200` | Soft-delete product (`isDeleted: true`, clears `barcodes`) |
| **Sessions** | `POST /api/sessions/finalize` | Bearer | `201` / `200` | Atomic one-shot finalization with slim `items[]`, DB-authoritative pricing & signed profit/loss |
| **Sessions** | `GET /api/sessions` | Bearer | `200` | Paginated session history (excludes `items` array) |
| **Sessions** | `GET /api/sessions/:id` | Bearer | `200` | Full frozen session snapshot including `items` |
| **Admin** | `GET /api/admin/pending-reviews` | Bearer + `ADMIN` | `200` | Paginated `PENDING` reviews (`submissionCount DESC, createdAt ASC`) |
| **Admin** | `POST /api/admin/pending-reviews/:id/approve` | Bearer + `ADMIN` | `200` | Atomically approve review (new `MasterProduct` or attach to `targetMasterProductId`) |
| **Admin** | `POST /api/admin/pending-reviews/:id/reject` | Bearer + `ADMIN` | `200` | Reject `PENDING` review with optional `{ reason }` & audit fields |
| **Admin** | `POST /api/admin/broadcast-update` | Bearer + `ADMIN` | `200` | Send FCM topic notification to `catalog_updates` |

---

### 5.2 Detailed Payload Contracts by Group

#### Group 1: Health
- **`GET /api/health`**
  - **Response (`200 OK` when `mongoose.connection.readyState === 1`):**
    ```json
    {
      "success": true,
      "data": {
        "status": "ok",
        "database": "connected",
        "environment": "development",
        "uptime": 12.345,
        "timestamp": "2026-11-29T01:00:00.000Z"
      },
      "message": "Service is healthy"
    }
    ```
  - **Response (`503 Service Unavailable` when DB is disconnected):**
    ```json
    {
      "success": false,
      "data": {
        "status": "degraded",
        "database": "disconnected",
        "environment": "production",
        "uptime": 12.345,
        "timestamp": "2026-11-29T01:00:00.000Z"
      },
      "message": "Database is not connected"
    }
    ```

#### Group 2: Auth (`/api/auth`)
- **Phone Normalization:** `phone` accepts `+2010...`, `002010...`, `2010...`, spaces/hyphens/parentheses and normalizes to `01[0125][0-9]{8}`.
- **`POST /api/auth/google/signup`** (`201 Created`)
  - **Body:** `{ "idToken": "<google_id_token>", "storeName": "سوبر ماركت الأمل", "phone": "01012345678", "password": "password123" }` (`storeName` 2–120 chars, `password` 6–128 chars)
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
  - **Body:** `{ "idToken": "<google_id_token>", "newPassword": "newPassword456" }` (`newPassword` 6–128 chars)
  - **Response `data`:** `{ "user": { ... }, "tokens": { "accessToken", "refreshToken" } }`
- **`POST /api/auth/logout`** (`200 OK`, Bearer required)
  - **Body (optional):** `{ "refreshToken"?: "<jwt_refresh_token>" }`. If `refreshToken` is provided, revokes only that device's `RefreshSession` (must belong to `req.user._id`). If omitted, revokes all active `RefreshSession` documents for the user.
  - **Response `data`:** `null`
- **`GET /api/auth/me`** (`200 OK`, Bearer required)
  - **Response `data`:** User object (without `passwordHash`, `refreshTokenHash`, `__v`).

#### Group 3: Master Catalog (`/api/catalog`)
- **`GET /api/catalog/master`** (Bearer required)
  - **Query:** `page` (default `1`), `limit` (default `50`, max `100`), `search` (optional — matches `name` regex, `category` regex, or exact `barcodes`), `category` (optional).
  - **Response `data`:** `{ "items": [MasterProduct...], "pagination": { "page": 1, "limit": 50, "total": 15, "totalPages": 1 } }`
- **`POST /api/catalog/master`** (Bearer + `ADMIN`)
  - **Body:** `{ "name": "نسكافيه جولد 100 جم", "category": "مشروبات", "unit": "علبة", "barcodes": ["7613036271103"] }` (`category` defaults to `'عام'`, `unit` to `'قطعة'`, `barcodes` to `[]`).
  - **Response (`201`):** Created `MasterProduct` with atomically incremented `catalogVersion`. (`409` on barcode conflict).
- **`PATCH /api/catalog/master/:id`** (Bearer + `ADMIN`)
  - **Body (at least 1 required):** `{ "name"?: string, "category"?: string, "unit"?: PRODUCT_UNIT, "isActive"?: boolean, "addBarcodes"?: string[] }`
  - **Response (`200`):** Updated `MasterProduct` with bumped `catalogVersion`.

#### Group 4: Store Catalog & Non-Destructive Sync (`/api/store`)
- **`POST /api/store/sync-master`** (Bearer required)
  - **Sync Rules:**
    1. Queries all `MasterProduct` documents with `catalogVersion > user.lastSyncedCatalogVersion` (sorted by `catalogVersion ASC, _id ASC`).
    2. Master products with `isActive: false` are collected into `summary.deactivatedMasterProductIds` and not inserted/updated.
    3. If a `StoreProduct` linked to `masterProductId` is `isDeleted: true`, **skips** it permanently.
    4. If linked & active, preserves merchant `name`, `category`, `unit`, and prices; appends only non-conflicting new barcodes via `$addToSet`.
    5. If unlinked, skips if all master barcodes conflict with existing active store products; otherwise inserts with `costPricePiasters: 0`, `sellingPricePiasters: null`, and non-conflicting barcodes.
    6. Executes via `bulkWrite({ ordered: false })` (idempotently absorbing `11000` races) and advances `user.lastSyncedCatalogVersion`.
  - **Response (`200`):**
    ```json
    {
      "products": [/* active StoreProduct[] */],
      "summary": {
        "addedCount": 3,
        "updatedBarcodesCount": 1,
        "catalogVersion": 6,
        "deactivatedMasterProductIds": ["6745abc..."]
      }
    }
    ```
- **`GET /api/store/products`** (Bearer required)
  - **Query:** `page` (default `1`), `limit` (default `100`, max `500`), `search` (optional), `category` (optional), `updatedAfter` (optional ISO 8601 datetime with offset, e.g. `2026-11-01T00:00:00.000Z` — filters `updatedAt > updatedAfter`).
  - **Response (`200`):**
    ```json
    {
      "items": [/* active StoreProduct[] sorted by name ASC, _id ASC */],
      "pagination": { "page": 1, "limit": 100, "total": 42, "totalPages": 1 }
    }
    ```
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
  - **Body (Slim `items[]` Contract):**
    ```json
    {
      "sessionUuid": "550e8400-e29b-41d4-a716-446655440001",
      "name": "جرد شهر نوفمبر 2026",
      "startedAt": "2026-11-26T10:00:00.000Z",
      "items": [
        {
          "storeProductId": "<ObjectId>",
          "quantity": 0.250
        },
        {
          "tempId": "tmp-new-01",
          "quantity": 3
        }
      ],
      "catalogUpdates": {
        "priceUpdates": [
          {
            "storeProductId": "<ObjectId>",
            "costPricePiasters": 1050,
            "sellingPricePiasters": 1450
          }
        ],
        "newProducts": [
          {
            "tempId": "tmp-new-01",
            "name": "منتج جديد",
            "category": "بقالة",
            "unit": "قطعة",
            "barcodes": ["622999999001"],
            "costPricePiasters": 500,
            "sellingPricePiasters": 700
          }
        ],
        "linkedBarcodes": [
          {
            "storeProductId": "<ObjectId>",
            "barcodes": ["622100000099"]
          }
        ]
      }
    }
    ```
  - **Contract Rules:**
    - Each `items[]` entry accepts only `{ storeProductId | tempId, quantity }` (`quantity > 0`, ≤ 3 decimal places). Any client-sent `name`, `category`, `unit`, `barcodes`, `costPricePiasters`, or `sellingPricePiasters` on `items[]` are stripped by Zod and never trusted.
    - Inside the transaction, `catalogUpdates` are applied first (so offline `priceUpdates` and `newProducts` take effect immediately). Then every referenced `StoreProduct` is loaded from MongoDB with store-ownership and `isDeleted: false` enforcement (`404` if missing or owned by another store).
    - `newProducts` reject client-supplied `_id` or `storeProductId` (IDs are server-generated; clients link via unique `tempId`).
    - `totalExpectedProfitPiasters` is **signed**: negative values record an expected loss when selling below cost, and `null` is stored when no item has a selling price.
    - Unknown barcodes from `newProducts` and `linkedBarcodes` (not in `MasterProduct` and not pre-existing on master-linked store products) are automatically queued in `PendingReview`.
  - **Response:** `201 Created` (first finalization) or `200 OK` (idempotent `sessionUuid` replay) with full `InventorySession` document.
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
  - **Response (`200`):** `{ "review": PendingReview, "masterProduct": MasterProduct }` (with `review.status: "APPROVED"`, `resolvedMasterProductId`, `reviewedBy`, `reviewedAt`, `rejectionReason: null`).
- **`POST /api/admin/pending-reviews/:id/reject`**
  - **Body (optional):** `{ "reason"?: string }` (1–300 chars; clients may also POST with an empty body).
  - **Response (`200`):** Updated `PendingReview` with `status: "REJECTED"`, `reviewedBy`, `reviewedAt`, and `rejectionReason`.
- **`POST /api/admin/broadcast-update`**
  - **Body:** `{ "title"?: string (default "Catalog Updated"), "body"?: string, "catalogVersion"?: positive int }`
  - **FCM Payload:** Sends to topic `'catalog_updates'` with `notification: { title, body }` and `data: { type: "CATALOG_UPDATE", catalogVersion: "<string>" }`.
  - **Non-Production Fallback:** If Firebase credentials are missing and `NODE_ENV !== 'production'`, logs and returns `{ "simulated": true, "topic": "catalog_updates", "catalogVersion": <int>, "messageId": null }`. In `production`, missing credentials throw `500`.

---

## 6. Verification, Tooling & Deployment Readiness

### 6.1 Automated Test Suite Inventory (36 Test Cases Across 6 Files)
Configured via `"test": "node --test tests/*.test.js"` covering unit, HTTP integration, security hardening, and real MongoDB Replica Set integration tests (all **36/36 passing**):
1. [`tests/auth.dev-fallback.test.js`](file:///e:/inventory-app-backend/tests/auth.dev-fallback.test.js) (**2 tests**): `DEV_MOCK:<googleId>:<email>` parsing and malformed token rejection (`401`).
2. [`tests/auth.test.js`](file:///e:/inventory-app-backend/tests/auth.test.js) (**12 tests**): `ADMIN_EMAIL` normalization, Egyptian phone normalization, Zod rejections, `auth` (`401`) & `requireRole` (`403`), per-user rate limit bucket isolation, `RefreshSession` indexes, `ADMIN` bootstrap role assignment, unregistered Google login (`404`), multi-device `RefreshSession` rotation, family-scoped reuse detection, single-device & all-device logout, and full HTTP auth lifecycle.
3. [`tests/catalog-store.test.js`](file:///e:/inventory-app-backend/tests/catalog-store.test.js) (**6 tests**): Partial unique indexes (`{ storeId, barcodes }` & `{ storeId, masterProductId }`), integer piaster validation, `ADMIN` RBAC & atomic `Counter` `catalogVersion` increments + bulk seeding, EGP-to-piaster conversion, cross-store barcode isolation, loose products, soft-delete barcode release, paginated `GET /api/store/products` + `updatedAfter`, and non-destructive incremental sync with `deactivatedMasterProductIds`.
4. [`tests/hardening.test.js`](file:///e:/inventory-app-backend/tests/hardening.test.js) (**4 tests**): Exact decimal half-up `egpToPiasters`, JWT `typ`/`iss`/`aud`/`HS256` enforcement, `env.js` validation (short/equal JWT secrets, production wildcard CORS rejection), and `GET /api/health` `503` DB-disconnected response + `X-Request-Id` header.
5. [`tests/sessions-admin.test.js`](file:///e:/inventory-app-backend/tests/sessions-admin.test.js) (**8 tests**): `>1MB` (1,200+ items) payload acceptance under `5mb` limit, slim `items[]` DB-authoritative pricing & signed profit/loss, fractional quantity (`0.250`) × integer piaster rounding, ACID `catalogUpdates`, `sessionUuid` idempotency + whole-transaction retry on `11000`, `PendingReview` cross-store deduplication, session history projection (`-items`), and Admin transactional approval, rejection with optional `reason` + audit fields, and simulated FCM broadcast.
6. [`tests/integration.replica-set.test.js`](file:///e:/inventory-app-backend/tests/integration.replica-set.test.js) (**4 tests**): Boots a real 1-node `MongoMemoryReplSet` (`wiredTiger`) with all Mongoose partial unique & TTL indexes synced, verifying:
   - Concurrent `finalizeSession` from two stores submitting the same unknown barcode (real `11000` partial unique index contention + whole-transaction retry → `submissionCount: 2`, zero 500s).
   - Concurrent `syncMasterCatalog` for the same store (real `{ storeId, masterProductId }` partial unique index + `bulkWrite` idempotency → zero duplicates).
   - `finalizeSession` DB-authoritative pricing after offline `priceUpdates` and negative `totalExpectedProfitPiasters` on a loss.
   - `approvePendingReview` ACID rollback on mid-transaction failure (verifying zero state leaks in `MasterProduct`, `Counter`, and `PendingReview`).

### 6.2 Idempotent Seeding Script (`npm run seed`)
- **Script:** [`src/scripts/seedMasterCatalog.js`](file:///e:/inventory-app-backend/src/scripts/seedMasterCatalog.js)
- **Default Dataset:** [`data/master-catalog.sample.json`](file:///e:/inventory-app-backend/data/master-catalog.sample.json) (15 Egyptian retail products including multi-barcode items like `شيبسي عائلي` and loose `كيلو` items like `سكر أبيض سايب`).
- **Safety Guarantees:** Validates all entries with Zod, detects duplicate barcodes within the input JSON before connecting to MongoDB, skips existing barcoded items (`barcodes: { $in: entry.barcodes }`) and existing loose items by name, and reserves a single atomic batch of `catalogVersion` numbers via `reserveCatalogVersions(toInsert.length)` before `MasterProduct.insertMany`.

### 6.3 Environment Template (`.env.example`) & Postman Collection
- **Environment Template:** [`.env.example`](file:///e:/inventory-app-backend/.env.example) documents all required and optional variables (`NODE_ENV`, `PORT`, `CORS_ORIGIN`, `MONGODB_URI`, distinct ≥32-char `JWT_ACCESS_SECRET` & `JWT_REFRESH_SECRET`, `JWT_ACCESS_EXPIRES_IN`, `JWT_REFRESH_EXPIRES_IN`, `GOOGLE_CLIENT_ID`, `ADMIN_EMAIL`, and `FIREBASE_*`).
- **Postman Collection:** [`docs/Inventory_App.postman_collection.json`](file:///e:/inventory-app-backend/docs/Inventory_App.postman_collection.json) covers all 6 route groups (`Health`, `Auth`, `Master Catalog`, `Store Catalog & Sync`, `Inventory Sessions`, `Admin Reviews & Broadcast`) with collection variables and automated test/pre-request scripts aligned with all updated contracts (slim `items[]`, paginated store products with `updatedAfter`, single-device logout, `deactivatedMasterProductIds`, optional rejection `reason`, and `/api/health` DB checks).

### 6.4 Live MongoDB Atlas & Firebase FCM Verification Status
- **MongoDB Replica Set / Transactions:** Multi-document ACID transactions (`withTransaction`), partial unique indexes, and TTL indexes are verified end-to-end against a real MongoDB engine via `MongoMemoryReplSet` in `tests/integration.replica-set.test.js`. **Deployment Note:** Production requires a MongoDB replica set (standard on MongoDB Atlas M0+ clusters; standalone local `mongod` instances without `--replSet` do not support transactions).
- **Firebase FCM:** Implemented via modular `firebase-admin/app` + `firebase-admin/messaging` (`src/config/firebase.js`, `src/modules/admin/admin.service.js`). When `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, and `FIREBASE_PRIVATE_KEY` are absent in `development`/`test`, broadcasts safely simulate and log; in `production`, missing credentials throw `500`.

### 6.5 Render.com Production Environment Checklist
Before deploying to Render.com (Web Service: Build Command `npm install`, Start Command `npm start`):
1. **Runtime & Process:**
   - [ ] Set `NODE_ENV=production`
   - [ ] Allow Render's injected `PORT` (or set `PORT=5000` if required; `env.js` defaults to `5000` and coerces integer).
   - [ ] Set `CORS_ORIGIN` to explicit frontend/admin origin(s) (comma-separated); `*` is rejected by `env.js` in `production`.
2. **Database (MongoDB Atlas):**
   - [ ] Set `MONGODB_URI` to an Atlas SRV connection string (replica set enabled for `withTransaction` support).
   - [ ] Whitelist Render outbound IPs (or `0.0.0.0/0` with strong credentials) in Atlas Network Access.
   - [ ] Run `npm run seed` once against production/staging to populate initial `MasterProduct` catalog and ensure indexes are built.
3. **Authentication & Secrets:**
   - [ ] Generate cryptographically strong, **distinct** ≥32-character secrets for `JWT_ACCESS_SECRET` and `JWT_REFRESH_SECRET`.
   - [ ] Set `JWT_ACCESS_EXPIRES_IN=15m` and `JWT_REFRESH_EXPIRES_IN=90d` (or desired TTLs).
   - [ ] Set `GOOGLE_CLIENT_ID` (mandatory in production — `DEV_MOCK:` is disabled when `NODE_ENV=production`).
   - [ ] Set `ADMIN_EMAIL` (lowercase/trimmed automatically) before the admin account signs up.
4. **Firebase Admin (FCM):**
   - [ ] Set `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, and `FIREBASE_PRIVATE_KEY` (escaped `\n` newlines are automatically converted by `env.js`). Required in `production` for `/api/admin/broadcast-update`.
5. **Health & Monitoring:**
   - [ ] Configure Render Health Check Path to `/api/health` (returns HTTP `200` when MongoDB is connected, `503` when disconnected).
