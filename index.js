import "dotenv/config";
import express from "express";
import cors from "cors";
import { MongoClient, ObjectId } from "mongodb";
import { createRemoteJWKSet, jwtVerify } from "jose";
import Stripe from "stripe";

const { MONGODB_URI, PORT = 8000 } = process.env;

if (!MONGODB_URI) {
    console.error("MONGODB_URI is missing. Check your .env file.");
    process.exit(1);
}

if (!process.env.CLIENT_URL) {
    console.warn("CLIENT_URL is not set, falling back to http://localhost:3000. Set it on your host or CORS and login checks will fail in production.");
}

// CLIENT_URL can hold several frontend URLs separated by commas, e.g.
//   CLIENT_URL=https://pizzahub.vercel.app,https://www.pizzahub.com
// Each one is reduced to its origin (no path, no trailing slash).
const allowedOrigins = (process.env.CLIENT_URL || "http://localhost:3000")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
        try {
            return new URL(s).origin;
        } catch {
            console.error(`CLIENT_URL has an invalid entry: "${s}". Use full URLs like https://your-app.vercel.app`);
            process.exit(1);
        }
    });

// The Next.js app (Better Auth) is the first entry; its /api/auth/jwks endpoint signs the tokens.
const authOrigin = allowedOrigins[0];
console.log("CORS allowed origins:", allowedOrigins.join(", "));

const app = express();

app.use(cors({
    origin(origin, callback) {
        // No Origin header = curl / server-to-server / same-origin: allow.
        if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
        console.warn(`CORS blocked origin: ${origin} (allowed: ${allowedOrigins.join(", ")})`);
        callback(null, false);
    },
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: true,
    maxAge: 86400, // browsers cache the preflight for a day
}));

// Stripe verifies its webhook signature against the exact bytes it sent, so
// /webhook must read the body BEFORE express.json() consumes the stream.
// Path-scoped: every other route still goes through express.json() as before.
app.use("/webhook", express.raw({ type: "application/json" }));

app.use(express.json({ limit: "1mb" }));

// ---------------------------------------------------------------------------
// Stripe (Checkout verification + recurring-billing webhook)
// ---------------------------------------------------------------------------
const stripeKey = process.env.STRIPE_SECRET_KEY;
const stripeWebhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
const premiumPriceId = process.env.STRIPE_PREMIUM_PRICE_ID;

if (!stripeKey) {
    console.warn("STRIPE_SECRET_KEY is not set: /verifyCheckout and /webhook will be unavailable.");
}
const stripe = stripeKey ? new Stripe(stripeKey) : null;

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------
const client = new MongoClient(MONGODB_URI);
try {
    await client.connect();
    console.log("Connected to MongoDB");
} catch (err) {
    console.error("MongoDB connection failed:", err.message);
    process.exit(1);
}

const db = client.db("PizzaHub");
const users = db.collection("user");
const pizzas = db.collection("addPizzaCollection");
const orders = db.collection("orders");
const transactions = db.collection("transactions");

// Indexes make the filtered/sorted lists below fast. Safe to run on every start.
try {
    await Promise.all([
        pizzas.createIndex({ status: 1, createdAt: -1 }),
        pizzas.createIndex({ vendorId: 1, status: 1 }),
        pizzas.createIndex({ status: 1, featured: 1 }),
        orders.createIndex({ customerId: 1, createdAt: -1 }),
        orders.createIndex({ vendorId: 1, createdAt: -1 }),
        transactions.createIndex({ vendorId: 1, createdAt: -1 }),
        // One transaction row per Stripe session: makes /verifyCheckout idempotent
        // even under a race between the API call and the webhook.
        transactions.createIndex(
            { stripeSessionId: 1 },
            { unique: true, partialFilterExpression: { stripeSessionId: { $exists: true } } }
        ),
    ]);
} catch (err) {
    console.warn("Could not create indexes:", err.message);
}

// ---------------------------------------------------------------------------
// Constants + helpers
// ---------------------------------------------------------------------------
const PIZZA_STATUSES = ["pending", "approved", "rejected", "inactive"];
const ORDER_STATUSES = ["pending", "accepted", "rejected", "cancelled"];
const FREE_PLAN_MAX_ACTIVE_ITEMS = 3;
const MAX_QUANTITY = 100;

const PIZZA_SORTS = {
    newest: { createdAt: -1 },
    oldest: { createdAt: 1 },
    price_asc: { price: 1 },
    price_desc: { price: -1 },
    name: { itemName: 1 },
};

const isValidId = (id) => typeof id === "string" && /^[0-9a-fA-F]{24}$/.test(id);
const asString = (v) => (typeof v === "string" && v.trim() !== "" ? v.trim() : null); // blocks ?x[$ne]=1
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const contains = (s) => ({ $regex: escapeRegExp(s), $options: "i" });
const roleFilter = (role) => ({ $regex: new RegExp("^" + escapeRegExp(role) + "\\s*$", "i") }); // tolerate "vendor "
const oneOf = (list) => list.slice(0, -1).join(", ") + " or " + list.at(-1);

const getPagination = (query) => {
    const page = Math.max(parseInt(query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(query.limit) || 10, 1), 100);
    return { page, limit, skip: (page - 1) * limit };
};

/** Reads an optional ?status= value. Returns {} if absent, {value} if valid, {error} if not. */
const readStatus = (raw, allowed) => {
    const s = asString(raw);
    if (!s) return {};
    return allowed.includes(s) ? { value: s } : { error: `status must be ${oneOf(allowed)}` };
};

/** Wraps a handler so every route shares one try/catch + 500 response. */
const handle = (failMessage, fn) => async (req, res) => {
    try {
        await fn(req, res);
    } catch (err) {
        console.error(err);
        res.status(500).send({ message: failMessage });
    }
};

const sendPage = (res, message, data, total, { page, limit }) =>
    res.status(200).send({ message, data, total, page, limit, totalPages: Math.max(Math.ceil(total / limit), 1) });

/** { pending: 3, approved: 5 } for any collection + filter, in a single query. */
const countByStatus = async (collection, match) => {
    const rows = await collection.aggregate([{ $match: match }, { $group: { _id: "$status", n: { $sum: 1 } } }]).toArray();
    return Object.fromEntries(rows.map((r) => [r._id, r.n]));
};
const sum = (counts) => Object.values(counts).reduce((a, b) => a + b, 0);

/** Adds vendorName to pizzas with ONE extra query (the menu and admin tables show it). */
const attachVendorNames = async (items) => {
    const ids = [...new Set(items.map((p) => p.vendorId))].filter(isValidId);
    if (!ids.length) return items;
    const vendors = await users.find({ _id: { $in: ids.map((i) => new ObjectId(i)) } }, { projection: { name: 1 } }).toArray();
    const names = new Map(vendors.map((v) => [String(v._id), v.name]));
    return items.map((p) => ({ ...p, vendorName: names.get(p.vendorId) ?? null }));
};

// Subscription state lives on the user document and is written ONLY by the
// verified Stripe flow (/verifyCheckout + the /webhook events).
const PREMIUM_SUBSCRIPTION_STATUSES = ["active", "trialing"];
const isPremium = (vendor) => {
    if (!vendor || vendor.subscriptionPlan !== "premium") return false;
    // subscriptionStatus is kept current by the webhook and wins when present
    // (past_due / canceled → not premium). Older records without it fall back
    // to the expiry date.
    if (vendor.subscriptionStatus) return PREMIUM_SUBSCRIPTION_STATUSES.includes(vendor.subscriptionStatus);
    return !vendor.subscriptionExpiresAt || new Date(vendor.subscriptionExpiresAt).getTime() > Date.now();
};

const subscriptionProjection = { subscriptionPlan: 1, subscriptionStatus: 1, subscriptionExpiresAt: 1 };

// Free plan: at most 3 listings that count toward the menu (pending or approved,
// so stockpiling pending pizzas can't be used to jump past the limit later).
// Premium: unlimited. Used by add-pizza AND every admin path that flips a pizza
// to "approved".
const activeListingsMatch = (vendorId, excludeId) => ({
    vendorId,
    status: { $in: ["pending", "approved"] },
    ...(excludeId ? { _id: { $ne: new ObjectId(excludeId) } } : {}),
});

/** True when granting/adding one more listing would take a free vendor past the cap. */
const freePlanLimitReached = async (vendorId, excludeId) => {
    if (!isValidId(vendorId)) return false; // legacy row with a broken vendorId: don't 500
    const vendor = await users.findOne({ _id: new ObjectId(vendorId) }, { projection: subscriptionProjection });
    if (isPremium(vendor)) return false;
    const others = await pizzas.countDocuments(activeListingsMatch(vendorId, excludeId));
    return others >= FREE_PLAN_MAX_ACTIVE_ITEMS;
};

// ---------------------------------------------------------------------------
// Auth middleware (one verifier for everything)
// ---------------------------------------------------------------------------
// A single shared JWKS instance: it caches keys. (The old code rebuilt it on every request.)
const authJwks = createRemoteJWKSet(new URL("/api/auth/jwks", authOrigin));

/** Verifies the Bearer token, then loads the fresh account so role/blocked status come from the DB. */
const requireAuth = async (req, res, next) => {
    const token = req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.split(" ")[1] : null;
    if (!token) return res.status(401).send({ message: "Unauthorized" });

    let payload;
    try {
        ({ payload } = await jwtVerify(token, authJwks));
    } catch (err) {
        console.error("JWT verification error:", err.message);
        return res.status(401).send({ message: "Invalid or expired token" });
    }

    try {
        const id = payload.sub;
        if (!isValidId(id)) return res.status(401).send({ message: "Unauthorized" });

        const account = await users.findOne({ _id: new ObjectId(id) });
        if (!account) return res.status(401).send({ message: "Unauthorized" });
        if (account.isBlocked) return res.status(403).send({ message: "Your account has been blocked" });

        req.user = {
            ...payload,
            id,
            role: String(account.role ?? "").trim().toLowerCase(),
            name: account.name,
            email: account.email,
            phone: account.phone,
        };
        next();
    } catch (err) {
        console.error(err);
        res.status(500).send({ message: "Could not verify account" });
    }
};

const requireRole = (...roles) => (req, res, next) =>
    roles.includes(req.user?.role) ? next() : res.status(403).send({ message: "You don't have permission to perform this action" });

// Replaces the old verifyAdmin (which trusted the token's role and ignored blocked accounts).
const verifyAdmin = [requireAuth, requireRole("admin")];

/** The signed-in user may touch their own record; admins may touch anyone's. */
const isOwner = (req, id) => req.user.role === "admin" || req.user.id === id;

/** Whose data to load. Admins may ask for another user's via the given id; everyone else gets their own. */
const scopeId = (req, asked) => (req.user.role === "admin" && isValidId(asked) ? asked : req.user.id);

// ---------------------------------------------------------------------------
// Basic routes
// ---------------------------------------------------------------------------
app.get("/", (req, res) => res.send("Welcome to PizzaHub!"));
app.get("/api/health", (req, res) => res.status(200).send({ message: "Server is healthy" }));

// ---------------------------------------------------------------------------
// MENU APIs
// ---------------------------------------------------------------------------

// Add Pizza: always starts as "pending" until an admin reviews it.
app.post("/addPizzaCollection", requireAuth, requireRole("vendor"), handle("Could not add pizza", async (req, res) => {
    const { itemName, category, description, price, location, images } = req.body;
    const vendorId = req.user.id; // taken from the verified token, never from the body

    const fields = {
        itemName: asString(itemName),
        category: asString(category),
        description: asString(description),
        location: asString(location),
    };
    const missing = Object.entries(fields).filter(([, v]) => !v).map(([k]) => k);
    if (missing.length || price === undefined || !images) {
        return res.status(400).send({ message: "itemName, category, description, price, location and images are required" });
    }
    if (typeof price !== "number" || price <= 0) {
        return res.status(400).send({ message: "price must be a positive number" });
    }
    if (!Array.isArray(images) || images.length === 0 || !images.every((i) => typeof i === "string")) {
        return res.status(400).send({ message: "images must be a non-empty array of image URLs" });
    }

    // Free vendors: at most 3 listings (pending or approved). Premium: unlimited.
    if (await freePlanLimitReached(vendorId)) {
        return res.status(403).send({
            message: `Free vendors can have at most ${FREE_PLAN_MAX_ACTIVE_ITEMS} active menu items. Upgrade to Premium for unlimited items.`,
        });
    }

    const now = new Date();
    const pizza = {
        vendorId, ...fields, price, images,
        featured: false, // only an admin can feature a pizza (see updatePizzaStatusCollection)
        status: "pending",
        createdAt: now,
        updatedAt: now,
    };
    const result = await pizzas.insertOne(pizza);
    res.status(201).send({ message: "Pizza added successfully", data: { ...pizza, _id: result.insertedId } });
}));

// Public list: approved only, with search / category / location / sort / pagination.
app.get("/getPizzaCollection", handle("Could not fetch pizzas", async (req, res) => {
    const filter = { status: "approved" };
    const search = asString(req.query.search);
    const category = asString(req.query.category);
    const location = asString(req.query.location);
    if (search) filter.itemName = contains(search);
    if (category) filter.category = contains(category);
    if (location) filter.location = contains(location);

    const sort = PIZZA_SORTS[asString(req.query.sort)] || PIZZA_SORTS.newest;
    const pg = getPagination(req.query);

    const [items, total] = await Promise.all([
        pizzas.find(filter).sort(sort).skip(pg.skip).limit(pg.limit).toArray(),
        pizzas.countDocuments(filter),
    ]);
    sendPage(res, "Pizzas fetched successfully", await attachVendorNames(items), total, pg);
}));

app.get("/featuredPizzaCollection", handle("Could not fetch featured pizzas", async (req, res) => {
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 8, 1), 50);
    const items = await pizzas.find({ status: "approved", featured: true }).sort({ createdAt: -1 }).limit(limit).toArray();
    res.status(200).send({ message: "Featured pizzas fetched successfully", data: await attachVendorNames(items) });
}));

// Public details: approved pizzas only.
app.get("/getPizzaDetailsCollection/:id", handle("Could not fetch pizza", async (req, res) => {
    if (!isValidId(req.params.id)) return res.status(400).send({ message: "Invalid pizza id" });
    const pizza = await pizzas.findOne({ _id: new ObjectId(req.params.id), status: "approved" });
    if (!pizza) return res.status(404).send({ message: "Pizza not found" });
    const [withVendor] = await attachVendorNames([pizza]);
    res.status(200).send({ message: "Pizza fetched successfully", data: withVendor });
}));

// Update Pizza: only the whitelisted fields below can change. Status, featured and ownership are admin/system-managed.
app.patch("/updatePizzaCollection/:id", requireAuth, handle("Could not update pizza", async (req, res) => {
    const { id } = req.params;
    if (!isValidId(id)) return res.status(400).send({ message: "Invalid pizza id" });

    const pizza = await pizzas.findOne({ _id: new ObjectId(id) });
    if (!pizza) return res.status(404).send({ message: "Pizza not found" });
    if (!isOwner(req, pizza.vendorId)) return res.status(403).send({ message: "You can only edit your own pizzas" });

    const update = {};
    for (const field of ["itemName", "category", "description", "location"]) {
        if (req.body[field] === undefined) continue;
        const v = asString(req.body[field]);
        if (!v) return res.status(400).send({ message: `${field} must be a non-empty string` });
        update[field] = v;
    }
    if (req.body.price !== undefined) {
        if (typeof req.body.price !== "number" || req.body.price <= 0) {
            return res.status(400).send({ message: "price must be a positive number" });
        }
        update.price = req.body.price;
    }
    if (req.body.images !== undefined) {
        const { images } = req.body;
        if (!Array.isArray(images) || images.length === 0 || !images.every((i) => typeof i === "string")) {
            return res.status(400).send({ message: "images must be a non-empty array of image URLs" });
        }
        update.images = images;
    }
    if (Object.keys(update).length === 0) return res.status(400).send({ message: "Nothing to update" });

    update.updatedAt = new Date();
    await pizzas.updateOne({ _id: new ObjectId(id) }, { $set: update });
    res.status(200).send({ message: "Pizza updated successfully" });
}));

// Delete Pizza (owner vendor, or admin).
app.delete("/deletePizzaCollection/:id", requireAuth, handle("Could not delete pizza", async (req, res) => {
    const { id } = req.params;
    if (!isValidId(id)) return res.status(400).send({ message: "Invalid pizza id" });

    const pizza = await pizzas.findOne({ _id: new ObjectId(id) }, { projection: { vendorId: 1 } });
    if (!pizza) return res.status(404).send({ message: "Pizza not found" });
    if (!isOwner(req, pizza.vendorId)) return res.status(403).send({ message: "You can only delete your own pizzas" });

    await pizzas.deleteOne({ _id: new ObjectId(id) });
    res.status(200).send({ message: "Pizza deleted successfully" });
}));

// My Pizzas: the signed-in vendor's pizzas (any status). ?vendorId= is no longer needed.
app.get("/getMyPizzaCollection", requireAuth, requireRole("vendor"), handle("Could not fetch pizzas", async (req, res) => {
    const filter = { vendorId: req.user.id };
    const status = readStatus(req.query.status, PIZZA_STATUSES);
    if (status.error) return res.status(400).send({ message: status.error });
    if (status.value) filter.status = status.value;
    const search = asString(req.query.search);
    if (search) filter.itemName = contains(search);

    const pg = getPagination(req.query);
    const [items, total] = await Promise.all([
        pizzas.find(filter).sort({ createdAt: -1 }).skip(pg.skip).limit(pg.limit).toArray(),
        pizzas.countDocuments(filter),
    ]);
    sendPage(res, "Your pizzas fetched successfully", items, total, pg);
}));

// Admin: every pizza, with status filter + search + pagination.
app.get("/getAdminPizzaCollection", verifyAdmin, handle("Could not fetch pizzas", async (req, res) => {
    const filter = {};
    const status = readStatus(req.query.status, PIZZA_STATUSES);
    if (status.error) return res.status(400).send({ message: status.error });
    if (status.value) filter.status = status.value;
    const search = asString(req.query.search);
    if (search) filter.itemName = contains(search);

    const pg = getPagination(req.query);
    const [items, total] = await Promise.all([
        pizzas.find(filter).sort({ createdAt: -1 }).skip(pg.skip).limit(pg.limit).toArray(),
        pizzas.countDocuments(filter),
    ]);
    sendPage(res, "Admin pizzas fetched successfully", await attachVendorNames(items), total, pg);
}));

// Admin review: approve or reject. Approval re-checks the free-plan cap so a
// vendor can't exceed 3 listings by parking them in "pending" first.
app.patch("/reviewPizzaCollection/:id", verifyAdmin, handle("Could not review pizza", async (req, res) => {
    const { id } = req.params;
    const { status, note } = req.body;
    if (!isValidId(id)) return res.status(400).send({ message: "Invalid pizza id" });
    if (status !== "approved" && status !== "rejected") {
        return res.status(400).send({ message: "status must be approved or rejected" });
    }

    const pizza = await pizzas.findOne({ _id: new ObjectId(id) }, { projection: { vendorId: 1, status: 1 } });
    if (!pizza) return res.status(404).send({ message: "Pizza not found" });

    if (status === "approved" && (await freePlanLimitReached(pizza.vendorId, id))) {
        return res.status(403).send({
            message: `Free vendors can have at most ${FREE_PLAN_MAX_ACTIVE_ITEMS} active menu items. This approval would exceed the limit.`,
        });
    }

    const result = await pizzas.updateOne(
        { _id: new ObjectId(id) },
        { $set: { status, reviewNote: asString(note), reviewedAt: new Date(), updatedAt: new Date() } }
    );
    if (result.matchedCount === 0) return res.status(404).send({ message: "Pizza not found" });
    res.status(200).send({ message: `Pizza ${status} successfully` });
}));

// Admin availability toggle (approved = visible, inactive = hidden) + featured flag.
app.patch("/updatePizzaStatusCollection/:id", verifyAdmin, handle("Could not update pizza status", async (req, res) => {
    const { id } = req.params;
    const { status, featured } = req.body;
    if (!isValidId(id)) return res.status(400).send({ message: "Invalid pizza id" });
    if (status !== "approved" && status !== "inactive") {
        return res.status(400).send({ message: "status must be approved or inactive" });
    }

    const pizza = await pizzas.findOne({ _id: new ObjectId(id) }, { projection: { vendorId: 1, status: 1 } });
    if (!pizza) return res.status(404).send({ message: "Pizza not found" });

    // Re-approving an inactive pizza counts like an approval for the free cap.
    if (status === "approved" && pizza.status !== "approved" && (await freePlanLimitReached(pizza.vendorId, id))) {
        return res.status(403).send({
            message: `Free vendors can have at most ${FREE_PLAN_MAX_ACTIVE_ITEMS} active menu items. This would exceed the limit.`,
        });
    }

    const update = { status, updatedAt: new Date() };
    if (typeof featured === "boolean") update.featured = featured;

    const result = await pizzas.updateOne({ _id: new ObjectId(id) }, { $set: update });
    if (result.matchedCount === 0) return res.status(404).send({ message: "Pizza not found" });
    res.status(200).send({ message: "Pizza status updated successfully" });
}));

app.delete("/adminDeletePizzaCollection/:id", verifyAdmin, handle("Could not delete pizza", async (req, res) => {
    if (!isValidId(req.params.id)) return res.status(400).send({ message: "Invalid pizza id" });
    const result = await pizzas.deleteOne({ _id: new ObjectId(req.params.id) });
    if (result.deletedCount === 0) return res.status(404).send({ message: "Pizza not found" });
    res.status(200).send({ message: "Pizza deleted successfully" });
}));

// ---------------------------------------------------------------------------
// ORDER APIs
// ---------------------------------------------------------------------------

// Create Order: customers only. customerId / vendorId come from the token and the pizza, never the body.
app.post("/createOrder", requireAuth, requireRole("customer"), handle("Could not create order", async (req, res) => {
    const { menuItemId, itemId, quantity, deliveryDate, deliveryAddress, note, message } = req.body;

    const targetId = asString(menuItemId) || asString(itemId);
    const address = asString(deliveryAddress);
    const dateInput = asString(deliveryDate);
    const qty = quantity == null || quantity === "" ? 1 : Number(quantity);

    if (!targetId || !dateInput || !address) {
        return res.status(400).send({ message: "menuItemId (or itemId), deliveryDate and deliveryAddress are required" });
    }
    if (!isValidId(targetId)) return res.status(400).send({ message: "menuItemId must be a valid id" });
    if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QUANTITY) {
        return res.status(400).send({ message: `quantity must be a whole number from 1 to ${MAX_QUANTITY}` });
    }
    if (address.length < 8 || address.length > 500) {
        return res.status(400).send({ message: "deliveryAddress must be between 8 and 500 characters" });
    }

    const date = new Date(dateInput);
    if (Number.isNaN(date.getTime())) return res.status(400).send({ message: "deliveryDate must be a valid date" });
    // yyyy-mm-dd payloads must not be in the past (string compare keeps it timezone-safe).
    if (/^\d{4}-\d{2}-\d{2}/.test(dateInput) && dateInput.slice(0, 10) < new Date().toLocaleDateString("en-CA")) {
        return res.status(400).send({ message: "deliveryDate can't be in the past" });
    }

    const pizza = await pizzas.findOne({ _id: new ObjectId(targetId) });
    if (!pizza) return res.status(404).send({ message: "Pizza not found" });

    // Orderable = approved AND the vendor account still exists and isn't blocked.
    const vendor = isValidId(pizza.vendorId)
        ? await users.findOne({ _id: new ObjectId(pizza.vendorId) }, { projection: { isBlocked: 1 } })
        : null;
    if (pizza.status !== "approved" || !vendor || vendor.isBlocked) {
        return res.status(409).send({ message: "This pizza is not available for ordering" });
    }

    const customerId = req.user.id;
    if (pizza.vendorId === customerId) return res.status(403).send({ message: "You cannot order your own pizza" });

    const duplicate = await orders.findOne(
        { customerId, menuItemId: targetId, deliveryDate: date, status: { $in: ["pending", "accepted"] } },
        { projection: { _id: 1 } }
    );
    if (duplicate) {
        return res.status(409).send({ message: "You already have an active order for this pizza on that delivery date" });
    }

    const now = new Date();
    const order = {
        customerId,
        customerName: asString(req.user.name) || "Customer",
        menuItemId: targetId,
        vendorId: pizza.vendorId,
        itemName: pizza.itemName,
        price: pizza.price,
        quantity: qty,
        deliveryDate: date,
        deliveryAddress: address,
        phone: asString(req.user.phone),
        note: asString(note) || asString(message),
        status: "pending",
        createdAt: now,
        updatedAt: now,
    };
    const result = await orders.insertOne(order);
    res.status(201).send({ message: "Order placed successfully", data: { ...order, _id: result.insertedId } });
}));

// My Orders: the signed-in customer's orders. ?customerId= is only honoured for admins.
app.get("/getMyOrders", requireAuth, handle("Could not fetch orders", async (req, res) => {
    const filter = { customerId: scopeId(req, asString(req.query.customerId)) };
    const status = readStatus(req.query.status, ORDER_STATUSES);
    if (status.error) return res.status(400).send({ message: status.error });
    if (status.value) filter.status = status.value;

    const items = await orders.find(filter).sort({ createdAt: -1 }).toArray();
    res.status(200).send({ message: "Orders fetched successfully", data: items });
}));

app.get("/getOrderDetails/:id", requireAuth, handle("Could not fetch order", async (req, res) => {
    if (!isValidId(req.params.id)) return res.status(400).send({ message: "Invalid order id" });
    const order = await orders.findOne({ _id: new ObjectId(req.params.id) });
    if (!order) return res.status(404).send({ message: "Order not found" });

    // The customer who ordered, the vendor fulfilling it, or an admin.
    if (!isOwner(req, order.customerId) && !isOwner(req, order.vendorId)) {
        return res.status(403).send({ message: "You don't have access to this order" });
    }
    res.status(200).send({ message: "Order fetched successfully", data: order });
}));

// Cancel: customer only, pending only. The status check sits inside the update, so two clicks can't both win.
app.patch("/cancelOrder/:id", requireAuth, handle("Could not cancel order", async (req, res) => {
    const { id } = req.params;
    if (!isValidId(id)) return res.status(400).send({ message: "Invalid order id" });

    const order = await orders.findOne({ _id: new ObjectId(id) }, { projection: { customerId: 1 } });
    if (!order) return res.status(404).send({ message: "Order not found" });
    if (!isOwner(req, order.customerId)) return res.status(403).send({ message: "You can only cancel your own orders" });

    const result = await orders.updateOne(
        { _id: new ObjectId(id), status: "pending" },
        { $set: { status: "cancelled", cancelledAt: new Date(), updatedAt: new Date() } }
    );
    if (result.matchedCount === 0) return res.status(409).send({ message: "Only pending orders can be cancelled" });
    res.status(200).send({ message: "Order cancelled successfully" });
}));

// Vendor orders: only orders for the signed-in vendor's own menu.
app.get("/getVendorOrders", requireAuth, requireRole("vendor"), handle("Could not fetch orders", async (req, res) => {
    const filter = { vendorId: req.user.id };
    const status = readStatus(req.query.status, ORDER_STATUSES);
    if (status.error) return res.status(400).send({ message: status.error });
    if (status.value) filter.status = status.value;

    const items = await orders.find(filter).sort({ createdAt: -1 }).toArray();
    res.status(200).send({ message: "Vendor orders fetched successfully", data: items });
}));

// Accept / reject: the vendor who owns the order, pending only (atomic, like cancel).
app.patch("/updateOrderStatus/:id", requireAuth, requireRole("vendor"), handle("Could not update order status", async (req, res) => {
    const { id } = req.params;
    const { status } = req.body;
    if (!isValidId(id)) return res.status(400).send({ message: "Invalid order id" });
    if (status !== "accepted" && status !== "rejected") {
        return res.status(400).send({ message: "status must be accepted or rejected" });
    }

    const order = await orders.findOne({ _id: new ObjectId(id) }, { projection: { vendorId: 1, status: 1 } });
    if (!order) return res.status(404).send({ message: "Order not found" });
    if (order.vendorId !== req.user.id) return res.status(403).send({ message: "You can only update orders for your own menu" });

    const result = await orders.updateOne(
        { _id: new ObjectId(id), status: "pending" },
        { $set: { status, updatedAt: new Date() } }
    );
    if (result.matchedCount === 0) {
        return res.status(409).send({ message: `Only pending orders can be updated (current: ${order.status})` });
    }
    res.status(200).send({ message: `Order ${status} successfully` });
}));

// ---------------------------------------------------------------------------
// USER APIs
// ---------------------------------------------------------------------------
const USER_LIST_FIELDS = { name: 1, email: 1, image: 1, role: 1, isBlocked: 1, phone: 1, createdAt: 1, subscriptionPlan: 1 };

app.get("/getUsers", verifyAdmin, handle("Could not fetch users", async (req, res) => {
    const filter = {};
    const search = asString(req.query.search);
    if (search) filter.$or = [{ name: contains(search) }, { email: contains(search) }];

    const role = asString(req.query.role);
    if (role) {
        if (!["customer", "vendor", "admin"].includes(role.toLowerCase())) {
            return res.status(400).send({ message: "role must be customer, vendor or admin" });
        }
        filter.role = roleFilter(role);
    }

    const pg = getPagination(req.query);
    const [items, total] = await Promise.all([
        users.find(filter, { projection: USER_LIST_FIELDS }).sort({ createdAt: -1 }).skip(pg.skip).limit(pg.limit).toArray(),
        users.countDocuments(filter),
    ]);
    sendPage(res, "Users fetched successfully", items.map((u) => ({ ...u, id: String(u._id) })), total, pg);
}));

app.get("/getProfile", requireAuth, handle("Could not fetch profile", async (req, res) => {
    const id = scopeId(req, asString(req.query.id));
    const profile = await users.findOne({ _id: new ObjectId(id) });
    if (!profile) return res.status(404).send({ message: "User not found" });
    res.status(200).send({ message: "Profile fetched successfully", data: { ...profile, id: String(profile._id) } });
}));

// Update Profile: basic fields only; role / isBlocked / subscription / email are rejected outright.
app.patch("/updateProfile", requireAuth, handle("Could not update profile", async (req, res) => {
    const forbidden = [
        "role", "isBlocked", "email",
        // Premium is only ever granted by the verified Stripe flow, never by a profile update.
        "subscriptionPlan", "subscriptionStatus", "subscriptionExpiresAt", "subscriptionStartedAt",
        "stripeCustomerId", "stripeSubscriptionId", "subscriptionPriceId",
    ].filter((f) => req.body[f] !== undefined);
    if (forbidden.length) {
        return res.status(403).send({ message: `You are not allowed to update: ${forbidden.join(", ")}` });
    }

    const id = scopeId(req, asString(req.body.id));
    const update = {};
    for (const field of ["name", "image", "phone", "address"]) {
        const v = asString(req.body[field]);
        if (v) update[field] = v;
    }
    if (Object.keys(update).length === 0) {
        return res.status(400).send({ message: "Provide at least one of: name, image, phone, address" });
    }

    update.updatedAt = new Date();
    const result = await users.updateOne({ _id: new ObjectId(id) }, { $set: update });
    if (result.matchedCount === 0) return res.status(404).send({ message: "User not found" });
    res.status(200).send({ message: "Profile updated successfully" });
}));

// Block / Unblock (admin). Optional feature, no marks, but kept working.
app.patch("/blockUser/:id", verifyAdmin, handle("Could not update user", async (req, res) => {
    const { id } = req.params;
    const { isBlocked } = req.body;
    if (!isValidId(id)) return res.status(400).send({ message: "Invalid user id" });
    if (typeof isBlocked !== "boolean") return res.status(400).send({ message: "isBlocked must be true or false" });
    if (id === req.user.id) return res.status(400).send({ message: "You can't block your own account" });

    const result = await users.updateOne({ _id: new ObjectId(id) }, { $set: { isBlocked, updatedAt: new Date() } });
    if (result.matchedCount === 0) return res.status(404).send({ message: "User not found" });
    res.status(200).send({ message: isBlocked ? "User blocked successfully" : "User unblocked successfully" });
}));

// ---------------------------------------------------------------------------
// DASHBOARD APIs (counts use one aggregate each instead of many countDocuments)
// ---------------------------------------------------------------------------
app.get("/vendorDashboardStats", requireAuth, requireRole("vendor"), handle("Could not fetch vendor stats", async (req, res) => {
    const vendorId = req.user.id;
    const [pizzaCounts, orderCounts, vendor] = await Promise.all([
        countByStatus(pizzas, { vendorId }),
        countByStatus(orders, { vendorId }),
        users.findOne({ _id: new ObjectId(vendorId) }, { projection: subscriptionProjection }),
    ]);

    res.status(200).send({
        message: "Vendor stats fetched successfully",
        data: {
            totalPizzas: sum(pizzaCounts),
            activePizzas: pizzaCounts.approved ?? 0,
            pendingPizzas: pizzaCounts.pending ?? 0, // new
            totalOrders: sum(orderCounts),           // new
            pendingOrders: orderCounts.pending ?? 0,
            acceptedOrders: orderCounts.accepted ?? 0,
            subscriptionPlan: isPremium(vendor) ? "premium" : "free",
        },
    });
}));

app.get("/customerDashboardStats", requireAuth, handle("Could not fetch customer stats", async (req, res) => {
    const counts = await countByStatus(orders, { customerId: scopeId(req, asString(req.query.customerId)) });
    res.status(200).send({
        message: "Customer stats fetched successfully",
        data: {
            totalOrders: sum(counts),
            pendingOrders: counts.pending ?? 0,
            acceptedOrders: counts.accepted ?? 0,
            rejectedOrders: counts.rejected ?? 0,
            cancelledOrders: counts.cancelled ?? 0, // new
        },
    });
}));

app.get("/adminDashboardStats", verifyAdmin, handle("Could not fetch admin stats", async (req, res) => {
    const [roleRows, pizzaCounts, totalTransactions] = await Promise.all([
        users.aggregate([{ $group: { _id: { $toLower: { $trim: { input: { $ifNull: ["$role", ""] } } } }, n: { $sum: 1 } } }]).toArray(),
        countByStatus(pizzas, {}),
        transactions.estimatedDocumentCount(),
    ]);
    const roles = Object.fromEntries(roleRows.map((r) => [r._id, r.n]));

    res.status(200).send({
        message: "Admin stats fetched successfully",
        data: {
            totalUsers: sum(roles),
            totalVendors: roles.vendor ?? 0,
            totalCustomers: roles.customer ?? 0,
            totalPizzas: sum(pizzaCounts),
            pendingPizzas: pizzaCounts.pending ?? 0,
            totalTransactions,
        },
    });
}));

// ---------------------------------------------------------------------------
// SUBSCRIPTION (read-only view of the plan state written by the Stripe flow)
// ---------------------------------------------------------------------------

// Stripe's raw status → the four values the dashboard renders
// (active | inactive | cancelled | past_due).
const DASHBOARD_SUBSCRIPTION_STATUSES = ["active", "inactive", "cancelled", "past_due"];
const displaySubscriptionStatus = (vendor, premium) => {
    const raw = String(vendor.subscriptionStatus ?? "").trim().toLowerCase();
    const mapped = raw === "canceled" ? "cancelled" : raw === "trialing" ? "active" : raw;
    if (DASHBOARD_SUBSCRIPTION_STATUSES.includes(mapped)) return mapped;
    return premium ? "active" : "inactive";
};

app.get("/getSubscription", requireAuth, requireRole("vendor"), handle("Could not fetch subscription", async (req, res) => {
    const vendorId = req.user.id;
    const vendor = await users.findOne(
        { _id: new ObjectId(vendorId) },
        { projection: { name: 1, ...subscriptionProjection, subscriptionStartedAt: 1, subscriptionApprovalStatus: 1 } }
    );
    if (!vendor) return res.status(404).send({ message: "Vendor not found" });

    const premium = isPremium(vendor);
    // plan = what they are subscribed to; isPremium = whether it is usable right now.
    const plan = vendor.subscriptionPlan === "premium" ? "premium" : "free";

    // Latest payment record drives payment/approval display on the vendor page
    // (falls back to the user-level gate for records from before this flow).
    const latest = await transactions
        .find({ vendorId })
        .sort({ createdAt: -1 })
        .limit(1)
        .toArray();

    res.status(200).send({
        message: "Subscription fetched successfully",
        data: {
            vendorId,
            vendorName: vendor.name,
            plan,
            isPremium: premium,
            status: displaySubscriptionStatus(vendor, premium),
            startedAt: vendor.subscriptionStartedAt ?? null,
            expiresAt: plan === "premium" ? vendor.subscriptionExpiresAt ?? null : null,
            maxActiveMenuItems: premium ? null : FREE_PLAN_MAX_ACTIVE_ITEMS,
            approvalStatus: latest[0]?.approvalStatus ?? vendor.subscriptionApprovalStatus ?? null,
            paymentStatus: latest[0]?.paymentStatus ?? null,
            refundStatus: latest[0]?.refundStatus ?? null,
            paymentAmount: latest[0]?.amountTotal ?? null,
            paymentCurrency: latest[0]?.currency ?? null,
            paymentAt: latest[0]?.createdAt ?? null,
        },
    });
}));

// ---------------------------------------------------------------------------
// STRIPE: verified Checkout activation + recurring-billing webhook
// ---------------------------------------------------------------------------
// The client only ever sends a session id. Every fact used to grant premium is
// re-read from the Stripe API below, so a forged payload can never activate it.

const priceIdOf = (subscription) => subscription?.items?.data?.[0]?.price?.id ?? null;
// Newer Stripe API versions moved current_period_end from the subscription
// onto its items; read whichever is present.
const periodEndOf = (subscription) =>
    subscription?.current_period_end ?? subscription?.items?.data?.[0]?.current_period_end ?? null;

/**
 * Records a verified Stripe payment as PENDING admin approval and stores the
 * Stripe ids on the user. Premium is NOT granted here — an admin must approve
 * the payment first (/approveSubscriptionPayment). Idempotent by stripeSessionId:
 * a re-verification or a racing webhook can never duplicate the row, and a
 * session that was already approved is never downgraded back to pending.
 */
const recordSubscriptionPayment = async (userId, session, subscription) => {
    const now = new Date();
    const customerId = typeof session.customer === "string" ? session.customer : session.customer?.id ?? null;

    // Re-verification of an already-approved session must not reset the gate.
    const existingTx = await transactions.findOne(
        { stripeSessionId: session.id },
        { projection: { approvalStatus: 1 } }
    );
    if (existingTx?.approvalStatus !== "approved") {
        await users.updateOne({ _id: new ObjectId(userId) }, {
            $set: {
                stripeCustomerId: customerId,
                stripeSubscriptionId: subscription.id,
                subscriptionPriceId: priceIdOf(subscription),
                subscriptionApprovalStatus: "pending",
                updatedAt: now,
            },
        });
    }

    await transactions.updateOne(
        { stripeSessionId: session.id },
        {
            $setOnInsert: {
                userId,
                vendorId: userId, // /getTransactions scopes rows by vendorId
                vendorName: session.customer_details?.name ?? null, // denormalised for the admin list
                customerEmail: session.customer_details?.email ?? session.customer_email ?? null,
                stripeSessionId: session.id,
                stripeCustomerId: customerId,
                stripeSubscriptionId: subscription.id,
                amountTotal: session.amount_total,
                currency: session.currency,
                paymentStatus: session.payment_status,
                subscriptionPlan: "premium",
                approvalStatus: "pending",
                createdAt: now,
            },
        },
        { upsert: true }
    );
};

/** Maps a Stripe Subscription back to the PizzaHub user that bought it. */
const findSubscriber = async (subscription) => {
    const metaId = subscription.metadata?.userId ?? subscription.metadata?.vendorId;
    if (isValidId(metaId)) {
        const byMeta = await users.findOne({ _id: new ObjectId(metaId) });
        if (byMeta) return byMeta;
    }
    const bySub = await users.findOne({ stripeSubscriptionId: subscription.id });
    if (bySub) return bySub;
    const customerId = typeof subscription.customer === "string" ? subscription.customer : subscription.customer?.id;
    return customerId ? users.findOne({ stripeCustomerId: customerId }) : null;
};

/** Syncs one Stripe Subscription onto the user doc: status + renewal date + ids. */
const syncSubscriptionState = async (userId, subscription) => {
    const update = {
        subscriptionStatus: subscription.status,
        stripeSubscriptionId: subscription.id,
        updatedAt: new Date(),
    };
    const priceId = priceIdOf(subscription);
    if (priceId) update.subscriptionPriceId = priceId;
    if (PREMIUM_SUBSCRIPTION_STATUSES.includes(subscription.status)) {
        // Premium is ONLY granted by an admin approval — a live Stripe
        // subscription alone must never activate it (payments can still be
        // pending or rejected). Vendors approved before this gate existed
        // keep their plan via the subscriptionPlan fallback.
        const current = await users.findOne(
            { _id: userId },
            { projection: { subscriptionApprovalStatus: 1, subscriptionPlan: 1 } }
        );
        if (current?.subscriptionApprovalStatus === "approved" || current?.subscriptionPlan === "premium") {
            update.subscriptionPlan = "premium"; // only ever written by this server
            const periodEnd = periodEndOf(subscription);
            if (periodEnd) update.subscriptionExpiresAt = new Date(periodEnd * 1000);
        }
    }
    await users.updateOne({ _id: userId }, { $set: update });
};

// POST /verifyCheckout { session_id } — activates premium after a Stripe Checkout payment.
// requireAuth + vendor role establish who is asking; the session itself must prove
// it was created for that same vendor (metadata.userId) and actually paid.
app.post("/verifyCheckout", requireAuth, requireRole("vendor"), handle("Could not verify checkout", async (req, res) => {
    const sessionId = asString(req.body.session_id);
    if (!sessionId) return res.status(400).send({ message: "session_id is required" });
    if (!stripe) return res.status(500).send({ message: "Stripe is not configured on the server" });

    let session;
    try {
        session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ["subscription"] });
    } catch (err) {
        if (err?.type === "StripeInvalidRequestError" || err?.code === "resource_missing") {
            return res.status(404).send({ message: "Checkout session not found" });
        }
        throw err; // → handle() 500
    }

    // 1. The session must belong to the signed-in vendor (metadata set at creation;
    //    the spec uses userId, the frontend's checkout route writes vendorId — accept either).
    const sessionUserId = session.metadata?.userId ?? session.metadata?.vendorId;
    if (sessionUserId !== req.user.id) {
        return res.status(403).send({ message: "This checkout session does not belong to you" });
    }
    // 2. Only subscription checkouts grant premium.
    if (session.mode !== "subscription") {
        return res.status(400).send({ message: "Invalid checkout session: subscription mode required" });
    }
    // 3. Payment must have actually gone through.
    if (session.status !== "complete") {
        return res.status(409).send({ message: "Checkout session is still pending" });
    }
    if (session.payment_status !== "paid") {
        return res.status(402).send({ message: "Payment for this checkout session has not been completed" });
    }

    const subscription = session.subscription;
    if (!subscription || typeof subscription === "string" || !subscription.id) {
        return res.status(400).send({ message: "Checkout session has no subscription" });
    }
    // 4. The subscription itself must be live.
    if (!PREMIUM_SUBSCRIPTION_STATUSES.includes(subscription.status)) {
        return res.status(402).send({ message: `Subscription is not active (status: ${subscription.status})` });
    }
    // 5. ...and it must be the premium price we sell.
    if (premiumPriceId && priceIdOf(subscription) !== premiumPriceId) {
        return res.status(400).send({ message: "This checkout session is not for the premium plan" });
    }

    await recordSubscriptionPayment(req.user.id, session, subscription);

    // Report the CURRENT approval state — re-verifying an already-approved
    // session says "approved", a fresh payment says "pending".
    const tx = await transactions.findOne(
        { stripeSessionId: session.id },
        { projection: { approvalStatus: 1 } }
    );
    const approvalStatus = tx?.approvalStatus ?? "pending";
    res.status(200).send({
        success: true,
        message: approvalStatus === "approved"
            ? "Premium subscription is active."
            : "Payment verified — waiting for admin approval.",
        subscription: {
            plan: approvalStatus === "approved" ? "premium" : "free",
            approvalStatus,
            paymentStatus: session.payment_status,
        },
    });
}));

// POST /webhook — Stripe sends signed events here (raw body: see the express.raw
// mount above the JSON parser). Recurring billing lives entirely in these events:
// the initial Checkout can't tell us about renewals, failed payments or cancels.
app.post("/webhook", handle("Could not process webhook", async (req, res) => {
    if (!stripe || !stripeWebhookSecret) {
        return res.status(500).send({ message: "Stripe webhook is not configured (set STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET)" });
    }

    // Signature check: recomputed from the exact bytes Stripe sent. Reject anything else.
    let event;
    try {
        event = stripe.webhooks.constructEvent(req.body, req.headers["stripe-signature"] || "", stripeWebhookSecret);
    } catch (err) {
        return res.status(400).send({ message: `Webhook signature verification failed: ${err.message}` });
    }

    switch (event.type) {
        // First payment completed → activate premium + record the transaction.
        case "checkout.session.completed": {
            const session = event.data.object;
            const userId = session.metadata?.userId ?? session.metadata?.vendorId; // spec vs frontend key
            const subId = typeof session.subscription === "string" ? session.subscription : session.subscription?.id;
            if (session.mode !== "subscription" || session.payment_status !== "paid" || !isValidId(userId) || !subId) {
                console.warn(`Webhook ${event.id}: session ${session.id} is not an activatable premium purchase`);
                break;
            }
            const subscription = await stripe.subscriptions.retrieve(subId);
            if (!PREMIUM_SUBSCRIPTION_STATUSES.includes(subscription.status)) break;
            if (premiumPriceId && priceIdOf(subscription) !== premiumPriceId) {
                console.warn(`Webhook ${event.id}: session ${session.id} is not for the premium price`);
                break;
            }
            // Records the payment as pending admin approval (same path as
            // /verifyCheckout — whichever arrives first wins the upsert).
            await recordSubscriptionPayment(userId, session, subscription);
            break;
        }

        // Renewals, plan changes, first payments → keep status + renewal date in sync.
        case "customer.subscription.created":
        case "customer.subscription.updated":
        case "invoice.paid": {
            let subscription = event.data.object;
            if (event.type === "invoice.paid") {
                // Invoices carry their subscription under parent... (new API) or subscription (old).
                const subId = subscription.parent?.subscription_details?.subscription ?? subscription.subscription;
                if (!subId) break; // one-off invoice, not subscription billing
                subscription = await stripe.subscriptions.retrieve(subId);
            }
            const user = await findSubscriber(subscription);
            if (!user) {
                console.warn(`Webhook ${event.id}: no user mapped to subscription ${subscription.id}`);
                break;
            }
            await syncSubscriptionState(user._id, subscription);
            break;
        }

        // A recurring payment failed: the signed invoice already says so, so mark
        // it immediately instead of waiting for Stripe's retry state to catch up.
        // (No API round-trip: the event itself is the source of truth here.)
        case "invoice.payment_failed": {
            const invoice = event.data.object;
            const subId = invoice.parent?.subscription_details?.subscription ?? invoice.subscription;
            if (!subId) break; // one-off invoice, not subscription billing
            const user = await findSubscriber({ id: subId, customer: invoice.customer });
            if (!user) {
                console.warn(`Webhook ${event.id}: no user mapped to subscription ${subId}`);
                break;
            }
            await users.updateOne(
                { _id: user._id },
                { $set: { subscriptionStatus: "past_due", updatedAt: new Date() } }
            );
            break;
        }

        // Canceled → premium ends immediately.
        case "customer.subscription.deleted": {
            const user = await findSubscriber(event.data.object);
            if (!user) break;
            await users.updateOne(
                { _id: user._id },
                {
                    $set: {
                        subscriptionPlan: "free",
                        subscriptionStatus: "canceled",
                        subscriptionExpiresAt: new Date(),
                        updatedAt: new Date(),
                    },
                }
            );
            break;
        }

        default:
            break; // unhandled event types are acknowledged so Stripe stops retrying them
    }

    res.status(200).send({ received: true });
}));

// ---------------------------------------------------------------------------
// TRANSACTIONS (read-only; written only by the verified Stripe flow above)
// ---------------------------------------------------------------------------
app.get("/getTransactions", requireAuth, requireRole("admin", "vendor"), handle("Could not fetch transactions", async (req, res) => {
    const asked = asString(req.query.vendorId);
    if (asked && !isValidId(asked)) return res.status(400).send({ message: "vendorId must be a valid id" });

    const filter = {};
    if (req.user.role === "vendor") {
        if (asked && asked !== req.user.id) return res.status(403).send({ message: "You can only view your own transactions" });
        filter.vendorId = req.user.id;
    } else if (asked) {
        filter.vendorId = asked; // admin, optionally scoped to one vendor
    }

    const items = await transactions.find(filter).sort({ createdAt: -1 }).toArray();
    const vendorIds = [...new Set(items.map((t) => t.vendorId))].filter(isValidId);
    const vendors = vendorIds.length
        ? await users.find({ _id: { $in: vendorIds.map((v) => new ObjectId(v)) } }, { projection: { name: 1, email: 1 } }).toArray()
        : [];
    const byId = new Map(vendors.map((v) => [String(v._id), v]));

    res.status(200).send({
        message: "Transactions fetched successfully",
        data: items.map((t) => {
            const v = byId.get(t.vendorId);
            return { ...t, vendor: v ? { id: String(v._id), name: v.name, email: v.email } : { id: t.vendorId } };
        }),
    });
}));

// GET /getSubscriptionPayments — admin list of subscription payment records
// (latest decision first). Real records only; an empty array is the expected
// state before the first checkout. Optional ?approvalStatus= filters.
app.get("/getSubscriptionPayments", verifyAdmin, handle("Could not fetch subscription payments", async (req, res) => {
    const filter = {};
    const approvalStatus = asString(req.query?.approvalStatus);
    if (approvalStatus) {
        if (!["pending", "approved", "rejected"].includes(approvalStatus)) {
            return res.status(400).send({ message: "approvalStatus must be pending, approved or rejected" });
        }
        filter.approvalStatus = approvalStatus;
    }

    const rows = await transactions
        .find(filter)
        .sort({ createdAt: -1 })
        .toArray();

    // Vendor name/email come from the account (the Stripe session may not
    // carry them) — one extra query, all ids at once.
    const vendorIds = [...new Set(rows.map((tx) => tx.vendorId).filter(Boolean))];
    const vendors = vendorIds.length
        ? await users
              .find({ _id: { $in: vendorIds.map((id) => new ObjectId(id)) } }, { projection: { name: 1, email: 1 } })
              .toArray()
        : [];
    const vendorById = new Map(vendors.map((v) => [String(v._id), v]));

    res.status(200).send({
        message: "Subscription payments fetched successfully",
        data: rows.map((tx) => {
            const vendor = tx.vendorId ? vendorById.get(String(tx.vendorId)) : undefined;
            return {
                id: String(tx._id),
                vendorId: tx.vendorId ?? null,
                vendorName: vendor?.name ?? tx.vendorName ?? null,
                vendorEmail: vendor?.email ?? tx.customerEmail ?? null,
            amountTotal: tx.amountTotal ?? null,
            currency: tx.currency ?? null,
            paymentStatus: tx.paymentStatus ?? null,
            approvalStatus: tx.approvalStatus ?? "pending",
            subscriptionPlan: tx.subscriptionPlan ?? "premium",
            stripeSessionId: tx.stripeSessionId ?? null,
            stripeSubscriptionId: tx.stripeSubscriptionId ?? null,
            createdAt: tx.createdAt ?? null,
            approvedAt: tx.approvedAt ?? null,
            rejectedAt: tx.rejectedAt ?? null,
            refundStatus: tx.refundStatus ?? null,
            refundId: tx.refundId ?? null,
            refundAmount: tx.refundAmount ?? null,
            refundedAt: tx.refundedAt ?? null,
            subscriptionCancelStatus: tx.subscriptionCancelStatus ?? null,
            rejectReason: tx.rejectReason ?? null,
            };
        }),
        total: rows.length,
    });
}));

// ---------------------------------------------------------------------------
// SUBSCRIPTION PAYMENTS (admin approval workflow)
// ---------------------------------------------------------------------------
// The frontend only ever sends a transaction id. Every fact used to approve,
// reject or refund is re-read from Stripe or claimed atomically below, so a
// forged payload can never grant premium, double-decide a payment or
// double-refund a charge.

/** Loads one payment record; sends 400/404 and returns null when it can't. */
const loadPaymentRecord = async (req, res) => {
    const transactionId = asString(req.body?.transactionId);
    if (!isValidId(transactionId)) {
        res.status(400).send({ message: "transactionId is required" });
        return null;
    }
    const tx = await transactions.findOne({ _id: new ObjectId(transactionId) });
    if (!tx) {
        res.status(404).send({ message: "Payment record not found" });
        return null;
    }
    return tx;
};

// POST /approveSubscriptionPayment { transactionId } — admin grants premium.
// The payment is re-read from Stripe first (paid? live subscription? our
// price?), then pending → approved is claimed atomically so two admins can
// never both decide, and a rejected record can never flip to approved.
app.post("/approveSubscriptionPayment", verifyAdmin, handle("Could not approve payment", async (req, res) => {
    const tx = await loadPaymentRecord(req, res);
    if (!tx) return;
    if (tx.approvalStatus === "approved") return res.status(409).send({ message: "This payment is already approved" });
    if (tx.approvalStatus !== "pending") return res.status(409).send({ message: "Only pending payments can be approved" });
    if (!stripe) return res.status(500).send({ message: "Stripe is not configured on the server" });
    if (!tx.stripeSessionId) return res.status(400).send({ message: "This record has no Stripe session to verify" });

    let session;
    try {
        session = await stripe.checkout.sessions.retrieve(tx.stripeSessionId, { expand: ["subscription"] });
    } catch (err) {
        if (err?.type === "StripeInvalidRequestError" || err?.code === "resource_missing") {
            return res.status(404).send({ message: "Checkout session no longer exists in Stripe" });
        }
        throw err; // → handle() 500
    }
    if (session.mode !== "subscription" || session.payment_status !== "paid") {
        return res.status(409).send({ message: "This checkout session has not been paid" });
    }
    const subscription = session.subscription;
    if (!subscription || typeof subscription === "string" || !subscription.id) {
        return res.status(400).send({ message: "Checkout session has no subscription" });
    }
    if (!PREMIUM_SUBSCRIPTION_STATUSES.includes(subscription.status)) {
        return res.status(409).send({
            message: `Subscription is not active (status: ${subscription.status}) — the vendor must check out again`,
        });
    }
    if (premiumPriceId && priceIdOf(subscription) !== premiumPriceId) {
        return res.status(400).send({ message: "This payment is not for the premium plan" });
    }

    // Claim the decision first: only one admin decision can ever win.
    const now = new Date();
    const claim = await transactions.updateOne(
        { _id: tx._id, approvalStatus: "pending" },
        { $set: { approvalStatus: "approved", approvedAt: now, approvedBy: req.user.id, paymentStatus: session.payment_status } }
    );
    if (claim.matchedCount === 0) {
        return res.status(409).send({ message: "This payment has already been decided" });
    }

    // Grant premium — only ever written by this server, only after approval.
    const customerId = typeof session.customer === "string" ? session.customer : session.customer?.id ?? null;
    const periodEnd = periodEndOf(subscription);
    await users.updateOne({ _id: new ObjectId(tx.vendorId) }, {
        $set: {
            subscriptionPlan: "premium",
            subscriptionApprovalStatus: "approved",
            subscriptionStatus: subscription.status,
            stripeCustomerId: customerId,
            stripeSubscriptionId: subscription.id,
            subscriptionPriceId: priceIdOf(subscription),
            subscriptionStartedAt: now,
            ...(periodEnd ? { subscriptionExpiresAt: new Date(periodEnd * 1000) } : {}),
            updatedAt: now,
        },
    });

    res.status(200).send({
        success: true,
        message: "Payment approved — premium activated for the vendor.",
        data: { id: String(tx._id), approvalStatus: "approved", approvedAt: now },
    });
}));

// POST /rejectSubscriptionPayment { transactionId, reason? } — admin rejects a
// pending payment: claims the decision, cancels the Stripe subscription (no
// more recurring charges), then revokes premium immediately. The claim runs
// BEFORE the cancellation so the decision can never be applied twice, and an
// approval racing this call re-reads Stripe and fails on the canceled sub.
app.post("/rejectSubscriptionPayment", verifyAdmin, handle("Could not reject payment", async (req, res) => {
    const tx = await loadPaymentRecord(req, res);
    if (!tx) return;
    if (tx.approvalStatus === "rejected") return res.status(409).send({ message: "This payment is already rejected" });
    if (tx.approvalStatus !== "pending") return res.status(409).send({ message: "Only pending payments can be rejected" });

    const now = new Date();
    const reason = asString(req.body?.reason);

    // 1. Claim pending → rejected (atomic: exactly one admin decision wins).
    const claim = await transactions.updateOne(
        { _id: tx._id, approvalStatus: "pending" },
        { $set: { approvalStatus: "rejected", rejectedAt: now, rejectedBy: req.user.id, ...(reason ? { rejectReason: reason } : {}) } }
    );
    if (claim.matchedCount === 0) {
        return res.status(409).send({ message: "This payment has already been decided" });
    }

    // 2. Cancel the Stripe subscription so billing stops. Idempotent: an
    //    already-canceled subscription counts as success (never double-cancel).
    let cancelStatus = "no_subscription";
    let canceledAt = null;
    if (tx.stripeSubscriptionId) {
        if (!stripe) {
            await transactions.updateOne({ _id: tx._id }, { $set: { subscriptionCancelStatus: "failed" } });
            return res.status(500).send({
                message: "Payment was rejected, but Stripe is not configured — cancel the subscription in the Stripe dashboard.",
            });
        }
        try {
            await stripe.subscriptions.cancel(tx.stripeSubscriptionId);
            cancelStatus = "canceled";
            canceledAt = new Date();
        } catch (err) {
            if (err?.code === "resource_missing" || err?.statusCode === 404) {
                cancelStatus = "already_canceled";
                canceledAt = now;
            } else {
                console.error(`Could not cancel subscription ${tx.stripeSubscriptionId}:`, err.message);
                await transactions.updateOne({ _id: tx._id }, { $set: { subscriptionCancelStatus: "failed" } });
                return res.status(502).send({
                    message: `Payment was rejected, but cancelling the Stripe subscription failed (${err.message}). Cancel it in the Stripe dashboard to stop recurring charges.`,
                });
            }
        }
    }
    await transactions.updateOne(
        { _id: tx._id },
        { $set: { subscriptionCancelStatus: cancelStatus, ...(canceledAt ? { subscriptionCanceledAt: canceledAt } : {}) } }
    );

    // 3. Revoke premium immediately (plan back to free → isPremium() is false).
    await users.updateOne({ _id: new ObjectId(tx.vendorId) }, {
        $set: {
            subscriptionPlan: "free",
            subscriptionApprovalStatus: "rejected",
            subscriptionStatus: "canceled", // dashboard maps this to "Cancelled"
            subscriptionExpiresAt: now,
            updatedAt: now,
        },
    });

    res.status(200).send({
        success: true,
        message: cancelStatus === "no_subscription"
            ? "Payment rejected and premium revoked."
            : "Payment rejected — the Stripe subscription was cancelled and premium revoked.",
        data: { id: String(tx._id), approvalStatus: "rejected", subscriptionCancelStatus: cancelStatus },
    });
}));

/**
 * Resolves the payment intent to refund for a checkout session.
 * Basil-era subscription checkouts expose NEITHER session.payment_intent NOR
 * invoice.payment_intent — walk session → subscription → invoice → invoice
 * payment instead. Returns null when nothing refundable is found.
 */
const resolvePaymentIntent = async (session) => {
    if (session.payment_intent) {
        return typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent.id;
    }
    const subId = typeof session.subscription === "string" ? session.subscription : session.subscription?.id;
    if (!subId) return null;
    const sub = await stripe.subscriptions.retrieve(subId);
    const invId = typeof sub.latest_invoice === "string" ? sub.latest_invoice : sub.latest_invoice?.id;
    if (!invId) return null;
    const payments = await stripe.invoicePayments.list({ invoice: invId, limit: 10 });
    const paid = payments.data.find((p) => p.payment?.type === "payment_intent" && p.status === "paid")
        ?? payments.data.find((p) => p.payment?.type === "payment_intent");
    const pi = paid?.payment?.payment_intent;
    return typeof pi === "string" ? pi : pi?.id ?? null;
};

// POST /refundSubscriptionPayment { transactionId } — admin issues a FULL
// refund through Stripe. Deliberately separate from approval/rejection:
// refunding never changes the approval decision. Duplicate protection is the
// atomic refundStatus claim (pending | succeeded block a second attempt;
// "failed" stays retryable).
app.post("/refundSubscriptionPayment", verifyAdmin, handle("Could not refund payment", async (req, res) => {
    const tx = await loadPaymentRecord(req, res);
    if (!tx) return;
    if (tx.paymentStatus !== "paid") return res.status(409).send({ message: "Only paid payments can be refunded" });
    if (tx.refundStatus === "succeeded") return res.status(409).send({ message: "This payment has already been refunded" });
    if (!stripe) return res.status(500).send({ message: "Stripe is not configured on the server" });
    if (!tx.stripeSessionId) return res.status(400).send({ message: "This record has no Stripe session to refund" });

    const now = new Date();
    const claim = await transactions.updateOne(
        { _id: tx._id, refundStatus: { $nin: ["pending", "succeeded"] } },
        { $set: { refundStatus: "pending", refundRequestedAt: now, refundRequestedBy: req.user.id } }
    );
    if (claim.matchedCount === 0) {
        return res.status(409).send({ message: "A refund for this payment is already in progress or completed" });
    }

    try {
        const session = await stripe.checkout.sessions.retrieve(tx.stripeSessionId);
        const paymentIntent = await resolvePaymentIntent(session);
        if (!paymentIntent) {
            await transactions.updateOne(
                { _id: tx._id, refundStatus: "pending" },
                { $set: { refundStatus: "failed", refundError: "Could not locate the payment to refund" } }
            );
            return res.status(409).send({ message: "This checkout session has no payment to refund" });
        }
        // Full refund: omitting `amount` refunds the entire charge.
        const refund = await stripe.refunds.create({ payment_intent: paymentIntent });
        await transactions.updateOne(
            { _id: tx._id, refundStatus: "pending" },
            {
                $set: {
                    refundStatus: refund.status, // succeeded | pending | failed
                    refundId: refund.id,
                    refundAmount: refund.amount,
                    refundedAt: new Date(),
                    refundedBy: req.user.id,
                },
            }
        );
        res.status(200).send({
            success: true,
            message: refund.status === "succeeded" ? "Full refund issued via Stripe." : `Refund created (status: ${refund.status}).`,
            data: { id: String(tx._id), refundStatus: refund.status, refundId: refund.id },
        });
    } catch (err) {
        console.error("Refund failed:", err);
        await transactions.updateOne(
            { _id: tx._id, refundStatus: "pending" },
            { $set: { refundStatus: "failed", refundError: String(err?.message ?? err).slice(0, 300) } }
        );
        res.status(502).send({
            message: `Refund failed: ${err?.message ?? "unknown error"}. Nothing was refunded — you can try again.`,
        });
    }
}));

// ---------------------------------------------------------------------------
// Fallbacks (keep these last)
// ---------------------------------------------------------------------------
app.use((req, res) => res.status(404).send({ message: "Route not found" }));

// Malformed JSON bodies etc. come here instead of leaking a stack trace.
app.use((err, req, res, next) => {
    if (err.type === "entity.parse.failed") return res.status(400).send({ message: "Invalid JSON body" });
    console.error(err);
    res.status(500).send({ message: "Something went wrong" });
});

// Serverless hosts (Vercel) import the app instead of listening on a port.
export default app;
if (!process.env.VERCEL) {
    app.listen(PORT, () => console.log(`PizzaHub API listening on port ${PORT}`));
}