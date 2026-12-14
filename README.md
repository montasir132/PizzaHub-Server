<div align="center">

# 🍕 PizzaHub Server — Backend API

**The engine behind PizzaHub.**

A RESTful backend for a role-based pizza ordering platform, built with Node.js, Express.js, and MongoDB. It supports pizza listings, order management, user profiles, dashboard statistics, and server-side authentication and authorization.

[![Live API](https://img.shields.io/badge/Live%20API-Vercel-000000?style=for-the-badge&logo=vercel&logoColor=white)](https://pizza-hub-server-tau.vercel.app)
[![Frontend](https://img.shields.io/badge/Frontend-PizzaHub-E63946?style=for-the-badge&logo=vercel&logoColor=white)](https://pizzahub-cyan.vercel.app)

[![Server Repo](https://img.shields.io/badge/Backend-GitHub-181717?style=for-the-badge&logo=github)](https://github.com/montasir132/PizzaHub-Server)
[![Client Repo](https://img.shields.io/badge/Frontend-GitHub-181717?style=for-the-badge&logo=github)](https://github.com/montasir132/PizzaHub)

</div>

---

## 📌 Overview

PizzaHub Server provides the APIs used by the PizzaHub frontend. It handles the platform's core business operations:

- Public pizza listing and featured-item retrieval
- Vendor pizza management
- Admin pizza review and moderation
- Customer order creation and tracking
- Vendor order processing
- User profile and account management
- Role-based dashboard statistics
- Subscription and transaction information

The frontend uses **Better Auth** for user authentication. This Express backend independently verifies incoming JWTs using **JOSE** and Better Auth's JWKS endpoint, then applies role and resource-ownership checks to protected operations.

---

## 🛠️ Tech Stack

<div align="center">

<img src="https://skillicons.dev/icons?i=nodejs,express,mongodb,js,vercel,git,github,postman&perline=8" alt="Backend tech stack" />

<br/><br/>

![Node.js](https://img.shields.io/badge/Node.js-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)
![Express.js](https://img.shields.io/badge/Express.js-000000?style=for-the-badge&logo=express&logoColor=white)
![MongoDB](https://img.shields.io/badge/MongoDB-47A248?style=for-the-badge&logo=mongodb&logoColor=white)
![JOSE](https://img.shields.io/badge/JOSE-JWT%20Verification-4B5563?style=for-the-badge)
![Stripe](https://img.shields.io/badge/Stripe-635BFF?style=for-the-badge&logo=stripe&logoColor=white)
![Vercel](https://img.shields.io/badge/Vercel-000000?style=for-the-badge&logo=vercel&logoColor=white)

</div>

| Layer | Technologies |
|---|---|
| Runtime | Node.js |
| API Framework | Express.js |
| Database | MongoDB Native Driver |
| Authentication | Better Auth JWT verification with JOSE/JWKS |
| Authorization | Role-based access control and ownership checks |
| Payments | Stripe server-side integration for Vendor subscriptions |
| Deployment | Vercel |

---

## ✨ Backend Features

### 🍕 Pizza Listing Management
- Retrieve approved and active pizza listings.
- Retrieve featured pizza listings.
- View an individual pizza's details.
- Allow Vendors to create, update, and delete their own listings.
- Allow Admins to review, approve, reject, update status, and remove listings.
- Retrieve Vendor-owned listings and Admin listing views.

### 📦 Order Management
- Customers can create orders for available listings.
- Customers can retrieve their own orders and order details.
- Customers can cancel eligible pending orders.
- Vendors can retrieve orders associated with their listings.
- Vendors can accept or reject pending orders, subject to authorization and ownership rules.

### 👥 User & Profile Management
- Retrieve users for Admin management.
- Retrieve the authenticated user's profile.
- Update profile information.
- Allow Admin account-management actions such as blocking or unblocking users, where enabled.

### 📊 Dashboard Statistics
Dedicated statistics endpoints provide data for:
- Vendor dashboard
- Customer dashboard
- Admin dashboard

### 💳 Vendor Subscription
- Retrieve Vendor subscription information.
- Retrieve transaction records.
- Stripe is intended for Vendor Premium subscriptions, not ordinary customer pizza orders.
- Premium access and listing limits must be enforced by the server, not trusted from frontend state.

> **Implementation note:** Keep this README aligned with the code currently deployed. If Stripe Checkout verification, webhook processing, or Admin payment approval is still being completed, do not describe those flows as production-ready until they are implemented and tested.

---

## 🔐 Authentication & Authorization

### Authentication Flow

1. A user signs in through the PizzaHub frontend using Better Auth.
2. The frontend obtains a JWT.
3. The frontend sends the token to protected backend endpoints:

```http
Authorization: Bearer <token>
```

4. The Express backend verifies the JWT using JOSE and the Better Auth JWKS endpoint.
5. The backend loads the corresponding user record and checks the user's role.
6. Protected operations apply ownership checks where required.

### Authorization Rules

| Role | Typical permissions |
|---|---|
| Customer | Browse pizzas, create and manage own eligible orders, view own dashboard data |
| Vendor | Manage own pizza listings, view and process orders associated with own listings, view own subscription |
| Admin | Manage users, review listings, access administrative data and dashboard statistics |

### Security Principles

- Missing or invalid authentication: `401 Unauthorized`
- Authenticated user without permission: `403 Forbidden`
- Never trust a user ID or role supplied in the request body for authorization.
- Derive the authenticated identity from the verified token.
- Verify resource ownership before updating or deleting user-owned resources.
- Validate request data on the server.
- Do not expose MongoDB credentials, Stripe secret keys, or other secrets to the client.

---

## 🧭 API Reference

**Production Base URL**

```text
https://pizza-hub-server-tau.vercel.app
```

**Local Base URL**

```text
http://localhost:8000
```

The following table documents the backend routes currently identified in the project. Protected routes require a valid Bearer token. Role and ownership requirements are enforced by the corresponding route middleware.

### General

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/` | API welcome/availability response |
| `GET` | `/api/health` | Health check |

### Pizza Listings

| Method | Endpoint | Purpose |
|---|---|---|
| `POST` | `/addPizzaCollection` | Create a pizza listing |
| `GET` | `/getPizzaCollection` | Retrieve public pizza listings |
| `GET` | `/featuredPizzaCollection` | Retrieve featured listings |
| `GET` | `/getPizzaDetailsCollection/:id` | Retrieve a pizza by ID |
| `PATCH` | `/updatePizzaCollection/:id` | Update an owned listing |
| `DELETE` | `/deletePizzaCollection/:id` | Delete an owned listing |
| `GET` | `/getMyPizzaCollection` | Retrieve the authenticated Vendor's listings |
| `GET` | `/getAdminPizzaCollection` | Retrieve listings for Admin review |
| `PATCH` | `/reviewPizzaCollection/:id` | Review a listing |
| `PATCH` | `/updatePizzaStatusCollection/:id` | Update listing status |
| `DELETE` | `/adminDeletePizzaCollection/:id` | Admin listing deletion |

### Orders

| Method | Endpoint | Purpose |
|---|---|---|
| `POST` | `/createOrder` | Create an order |
| `GET` | `/getMyOrders` | Retrieve the authenticated Customer's orders |
| `GET` | `/getOrderDetails/:id` | Retrieve order details |
| `PATCH` | `/cancelOrder/:id` | Cancel an eligible order |
| `GET` | `/getVendorOrders` | Retrieve orders for the authenticated Vendor |
| `PATCH` | `/updateOrderStatus/:id` | Update an order's status |

### Users & Profiles

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/getUsers` | Retrieve users for Admin management |
| `GET` | `/getProfile` | Retrieve the authenticated user's profile |
| `PATCH` | `/updateProfile` | Update profile information |
| `PATCH` | `/blockUser/:id` | Admin user block/unblock action |

### Dashboard Statistics

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/vendorDashboardStats` | Vendor dashboard statistics |
| `GET` | `/customerDashboardStats` | Customer dashboard statistics |
| `GET` | `/adminDashboardStats` | Admin dashboard statistics |

### Subscription & Transactions

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/getSubscription` | Retrieve subscription information |
| `GET` | `/getTransactions` | Retrieve transaction records |

> Request bodies, query parameters, response schemas, and exact role requirements should be checked against the current route implementation. This reference intentionally does not invent payload formats.

---

## 🗄️ Database Design

**Database:** `PizzaHub`

The backend uses the existing MongoDB collections below. Collection names are case-sensitive and should remain consistent with the application code.

| Collection | Purpose | Example data |
|---|---|---|
| `user` | Better Auth user records and application profile/role data | name, email, role, image, profile and subscription fields |
| `addPizzaCollection` | Vendor pizza listings | vendor reference, name, description, category, price, images, location, status |
| `orders` | Customer orders and Vendor order workflow | customer, Vendor, pizza reference, delivery details, status, timestamps |
| `transactions` | Payment and transaction records | user/Vendor reference, amount, currency, Stripe references, status, timestamps |

The exact document schema is defined by the current application code. Avoid creating duplicate collections such as `users`, `menuItems`, or `payments` unless the data model is intentionally migrated.

---

## ⚙️ Run Locally

### Prerequisites

- Node.js (use a version supported by the project's `package.json` and deployment runtime)
- npm
- MongoDB Atlas account or local MongoDB instance
- Access to the PizzaHub frontend configuration for Better Auth JWT verification
- Stripe account and test keys if working on Vendor subscription payments

### 1. Clone the Backend Repository

```bash
git clone https://github.com/montasir132/PizzaHub-Server.git
cd PizzaHub-Server
```

### 2. Install Dependencies

```bash
npm install
```

### 3. Configure Environment Variables

Create a `.env` file in the backend root directory and add the variables required by the project:

```env
PORT=8000
MONGODB_URI=
CLIENT_URL=http://localhost:3000

# Stripe — required only when the subscription payment routes are enabled
STRIPE_SECRET_KEY=
STRIPE_WEBHOOK_SECRET=
STRIPE_PREMIUM_PRICE_ID=
```

Do not commit `.env` to Git.

### 4. Start the Development Server

Use the script defined in `package.json`. For example, if the project has a `dev` script:

```bash
npm run dev
```

Otherwise, use the actual script configured in the repository.

The local API should be available at:

```text
http://localhost:8000
```

Check the health endpoint:

```http
GET http://localhost:8000/api/health
```

---

## 🔑 Environment Variables

| Variable | Required | Description |
|---|---|---|
| `MONGODB_URI` | Yes | MongoDB connection string |
| `CLIENT_URL` | Yes | Allowed frontend origin and Better Auth JWKS base URL |
| `PORT` | Local development | Express server port; deployment may provide its own port |
| `STRIPE_SECRET_KEY` | If Stripe backend integration is enabled | Server-side Stripe secret key |
| `STRIPE_WEBHOOK_SECRET` | If Stripe webhooks are enabled | Stripe webhook signing secret |
| `STRIPE_PREMIUM_PRICE_ID` | If Premium Checkout uses a configured Price | Stripe recurring Price ID |

**Important:** The backend verifies Better Auth JWTs using the configured frontend origin's JWKS endpoint. `CLIENT_URL` must point to the correct frontend origin. Do not add a trailing slash unless the application normalizes it.

Never publish actual environment variable values in this README, GitHub, screenshots, or logs.

---

## 💳 Stripe Subscription Notes

PizzaHub uses Stripe for Vendor Premium subscriptions. Customer pizza ordering is a separate workflow and should not be treated as a Stripe subscription.

A secure subscription flow should follow these principles:

1. The authenticated Vendor starts Checkout.
2. Stripe processes the subscription payment.
3. The backend verifies the Checkout Session directly with Stripe.
4. The backend checks the authenticated Vendor identity against trusted Checkout metadata.
5. Transaction records are stored idempotently.
6. Premium access is granted only after the configured verification and approval rules are satisfied.
7. Subscription renewals, payment failures, and cancellations are synchronized from verified Stripe webhook events.

If Admin approval is enabled, a successful Stripe payment must remain pending until an authorized Admin approves it. Rejecting a subscription should prevent future recurring charges; a refund is a separate action and must not be assumed to happen automatically.

For local webhook development, use the Stripe CLI only after confirming the actual webhook route implemented by the project:

```bash
stripe listen --forward-to localhost:8000/<your-actual-webhook-route>
```

Do not assume a webhook URL or event handler exists until it is present in the backend code and configured in Stripe.

---

## 🚀 Deployment

The backend is deployed separately from the Next.js frontend on Vercel.

Before deploying:

- Set `MONGODB_URI` in the Backend Vercel project's Environment Variables.
- Set `CLIENT_URL` to the deployed frontend origin.
- Add Stripe server-side secrets only if the corresponding Stripe features are implemented.
- Confirm the MongoDB Atlas network and database-user permissions.
- Confirm the frontend sends the expected Bearer JWT.
- Confirm the backend JWKS URL points to the deployed Better Auth application.
- Configure the production Stripe webhook URL and required events if webhooks are enabled.
- Redeploy after changing Environment Variables.

**Production services**

- Frontend: [pizzahub-cyan.vercel.app](https://pizzahub-cyan.vercel.app)
- Backend: [pizza-hub-server-tau.vercel.app](https://pizza-hub-server-tau.vercel.app)

---

## 🧪 Testing Checklist

- [ ] API root and health endpoint respond.
- [ ] Public listing endpoint returns only publicly eligible listings.
- [ ] Pizza details endpoint handles invalid IDs safely.
- [ ] Vendor can manage only their own listings.
- [ ] Admin-only listing review endpoints reject non-admin users.
- [ ] Customer can access only their own order data.
- [ ] Vendor can process only orders associated with their listings.
- [ ] Pending-order cancellation and status transitions are enforced server-side.
- [ ] Profile responses do not expose sensitive authentication fields.
- [ ] Dashboard statistics are scoped to the authenticated role/user.
- [ ] Free/Premium listing limits are enforced on the backend.
- [ ] Stripe verification and webhook signatures are checked when enabled.
- [ ] Duplicate payment verification does not create duplicate transactions.

---

## 📁 Project Structure

The current backend keeps its API implementation primarily in the main Express entry file.

```text
PizzaHub-Server/
├── index.js
├── package.json
├── package-lock.json
├── .env                  # Local only; never commit
├── .gitignore
└── README.md
```

If the repository contains additional configuration or source files, retain and document the actual structure rather than moving files solely to match this example.

---

## 👨‍💻 Author

**Montasir Alam**

- GitHub: [@montasir132](https://github.com/montasir132)
- Frontend Repository: [PizzaHub](https://github.com/montasir132/PizzaHub)
- Backend Repository: [PizzaHub-Server](https://github.com/montasir132/PizzaHub-Server)

<div align="center">

Made with ❤️ and 🍕

</div>
