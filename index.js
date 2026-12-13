import "dotenv/config";
import express from "express";
import cors from "cors";
import { MongoClient, ObjectId } from "mongodb";
import { createRemoteJWKSet, jwtVerify } from "jose";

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

app.use(express.json({ limit: "1mb" }));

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

// Subscription state lives on the user document (written later by Stripe).
const isPremium = (vendor) =>
    !!vendor &&
    vendor.subscriptionPlan === "premium" &&
    (!vendor.subscriptionExpiresAt || new Date(vendor.subscriptionExpiresAt).getTime() > Date.now());

const subscriptionProjection = { subscriptionPlan: 1, subscriptionExpiresAt: 1 };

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

    // Free vendors: at most 3 active (approved) items. Premium: unlimited.
    const vendor = await users.findOne({ _id: new ObjectId(vendorId) }, { projection: subscriptionProjection });
    if (!isPremium(vendor)) {
        const activeCount = await pizzas.countDocuments({ vendorId, status: "approved" });
        if (activeCount >= FREE_PLAN_MAX_ACTIVE_ITEMS) {
            return res.status(403).send({
                message: `Free vendors can have at most ${FREE_PLAN_MAX_ACTIVE_ITEMS} active menu items. Upgrade to Premium for unlimited items.`,
            });
        }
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

// Admin review: approve or reject.
app.patch("/reviewPizzaCollection/:id", verifyAdmin, handle("Could not review pizza", async (req, res) => {
    const { id } = req.params;
    const { status, note } = req.body;
    if (!isValidId(id)) return res.status(400).send({ message: "Invalid pizza id" });
    if (status !== "approved" && status !== "rejected") {
        return res.status(400).send({ message: "status must be approved or rejected" });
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
    const forbidden = ["role", "isBlocked", "subscriptionPlan", "subscriptionExpiresAt", "email"].filter((f) => req.body[f] !== undefined);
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
// SUBSCRIPTION (information only, no payment integration)
// ---------------------------------------------------------------------------
app.get("/getSubscription", requireAuth, requireRole("vendor"), handle("Could not fetch subscription", async (req, res) => {
    const vendorId = req.user.id;
    const vendor = await users.findOne({ _id: new ObjectId(vendorId) }, { projection: { name: 1, ...subscriptionProjection } });
    if (!vendor) return res.status(404).send({ message: "Vendor not found" });

    const premium = isPremium(vendor);
    res.status(200).send({
        message: "Subscription fetched successfully",
        data: {
            vendorId,
            vendorName: vendor.name,
            plan: premium ? "premium" : "free",
            isPremium: premium,
            expiresAt: premium ? vendor.subscriptionExpiresAt ?? null : null,
            maxActiveMenuItems: premium ? null : FREE_PLAN_MAX_ACTIVE_ITEMS,
        },
    });
}));

// ---------------------------------------------------------------------------
// TRANSACTIONS (read-only; written only by a future verified payment flow)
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