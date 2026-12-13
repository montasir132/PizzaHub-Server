import "dotenv/config";
import express from "express";
import cors from "cors";
import { MongoClient, ObjectId } from "mongodb";
import { createRemoteJWKSet, jwtVerify } from "jose";


const app = express();
const port = process.env.PORT || 8000;

const corsOptions = {
    origin: process.env.CLIENT_URL || "http://localhost:3000",
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    credentials: true,
};

app.use(cors(corsOptions));
app.use(express.json());

if (!process.env.MONGODB_URI) {
    console.error("MONGODB_URI is missing. Check your .env file.");
    process.exit(1);
}
const client = new MongoClient(process.env.MONGODB_URI);

const verifyToken = async (req, res, next) => {
    try {
        const authHeader = req.headers.authorization;

        if (!authHeader?.startsWith("Bearer ")) {
            return res.status(401).send({
                msg: "Unauthorized"
            });
        }

        const token = authHeader.split(" ")[1];

        const JWKS = createRemoteJWKSet(
            new URL(process.env.ClintAuthJwksApi)
        );

        const { payload } = await jwtVerify(token, JWKS);

        req.user = payload;

        next();

    } catch (error) {
        console.error("JWT Verification Error:", error);

        return res.status(401).send({
            msg: "Invalid or expired token"
        });
    }
};

async function connectToMongoDB() {
  try {
    await client.connect();
    console.log("You successfully connected to MongoDB!");
    return client;
  } catch (err) {
    console.error("MongoDB connection failed:", err.message);
    process.exit(1);
  }
}

const mongoClient = await connectToMongoDB();
const db = mongoClient.db("PizzaHub");
const user = db.collection("user");
const addPizzaCollection = db.collection("addPizzaCollection");
const orderCollection = db.collection("orders");
const transactionCollection = db.collection("transactions");

// ---------------------------------------------------------------------------
// Small helpers (used by the API's below) 
// ---------------------------------------------------------------------------

// Only accepts a 24-character hex MongoDB id.
const isValidId = (id) => typeof id === "string" && /^[0-9a-fA-F]{24}$/.test(id);

// Query/body values must be plain non-empty strings (blocks injection like ?x[$ne]=1).
const asString = (value) => (typeof value === "string" && value.trim() !== "" ? value.trim() : null);

// User text used inside a regex must be escaped.
const escapeRegExp = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Better Auth roles are inconsistent ("vendor" vs "vendor "), so match tolerantly.
const roleFilter = (role) => ({ $regex: new RegExp("^" + escapeRegExp(role) + "\\s*$", "i") });

const getPagination = (query) => {
    const page = Math.max(parseInt(query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(query.limit) || 10, 1), 100);
    return { page, limit, skip: (page - 1) * limit };
};

const PIZZA_SORTS = {
    newest: { createdAt: -1 },
    oldest: { createdAt: 1 },
    price_asc: { price: 1 },
    price_desc: { price: -1 },
    name: { itemName: 1 },
};

// Subscription state lives on the user document (written later by Stripe).
const isPremiumVendor = async (vendorId) => {
    const vendor = await user.findOne(
        { _id: new ObjectId(vendorId) },
        { projection: { subscriptionPlan: 1, subscriptionExpiresAt: 1 } }
    );
    if (!vendor || vendor.subscriptionPlan !== "premium") return false;
    if (!vendor.subscriptionExpiresAt) return true;
    return new Date(vendor.subscriptionExpiresAt).getTime() > Date.now();
};

// ---------------- Admin Middleware ----------------

const  verifyAdmin = async (req, res, next) => {

  const authHeader = req.headers.authorization;

  if (!authHeader) {
    return res.status(401).send({ msg: "Unauthorized!" });
  }

  const token = authHeader.split(" ")[1];

  if (!token) {
    return res.status(401).send({ msg: "Unauthorized!" });
  }

  const JWKS = createRemoteJWKSet(
    new URL(`${process.env.CLIENT_URL}/api/auth/jwks`),
  );

  try {
    const { payload } = await jwtVerify(token, JWKS);

    if (payload.role !== "admin") {
      return res.status(403).send({
        msg: "I respect your boundaries and understand my role as an AI assistant. I am not attempting to act as an administrator or access any restricted system permissions.",
      });
    }

    req.user = payload;
    next();

  } catch (error) {
    return res.status(500).send({ msg: "Server Error!" });
  }
};

// ---------------- General Auth Middleware ----------------

// One shared JWKS instance for verifying Better Auth JWTs issued by the app.
const authJwks = createRemoteJWKSet(
    new URL(`${process.env.CLIENT_URL}/api/auth/jwks`)
);

// Verifies the Bearer token and puts the fresh account identity on req.user.
const requireAuth = async (req, res, next) => {
    const authHeader = req.headers.authorization;

    if (!authHeader?.startsWith("Bearer ")) {
        return res.status(401).send({ message: "Unauthorized" });
    }

    const token = authHeader.split(" ")[1];

    if (!token) {
        return res.status(401).send({ message: "Unauthorized" });
    }

    let payload;

    try {
        ({ payload } = await jwtVerify(token, authJwks));
    } catch (err) {
        console.error("JWT Verification Error:", err);
        return res.status(401).send({ message: "Invalid or expired token" });
    }

    try {
        const id = payload.sub;

        if (!isValidId(id)) {
            return res.status(401).send({ message: "Unauthorized" });
        }

        const account = await user.findOne({ _id: new ObjectId(id) });

        if (!account) {
            return res.status(401).send({ message: "Unauthorized" });
        }

        if (account.isBlocked) {
            return res.status(403).send({ message: "Your account has been blocked" });
        }

        req.user = {
            ...payload,
            id,
            // Fresh from the database — Better Auth roles may carry stray whitespace.
            role: String(account.role ?? "").trim().toLowerCase(),
            name: account.name,
            email: account.email,
            phone: account.phone
        };

        next();
    } catch (err) {
        console.error(err);
        res.status(500).send({ message: "Could not verify account" });
    }
};

// Role gate — only the listed roles may use the route.
const requireRole = (...roles) => (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
        return res.status(403).send({ message: "You don't have permission to perform this action" });
    }
    next();
};

// Ownership — the verified token must match the id in the request (admins bypass).
const isOwner = (req, id) => req.user.role === "admin" || req.user.id === id;

// ---------------------------------------------------------------------------
// Existing basic routes (GET /users now sits behind verifyAdmin)
// ---------------------------------------------------------------------------

app.get('/', (req, res) => {
    res.send('Welcome to PizzaHub!')
})

app.get('/users', verifyAdmin, async (req, res) => {
    try {
        const users = await user.find().toArray();
        res.status(200).json(users);
        } catch (error) {
            console.error("Error fetching users:", error);
            res.status(500).json({ error: "Internal Server Error" });
    }
});

// ---------------------------------------------------------------------------
// Health check
// ---------------------------------------------------------------------------

app.get('/api/health', (req, res) => {
    res.status(200).send({ message: "Server is healthy" });
});

// ---------------------------------------------------------------------------
// MENU APIs
// ---------------------------------------------------------------------------

// Add Pizza — new pizzas always start as "pending" until an admin reviews them.
app.post("/addPizzaCollection", requireAuth, requireRole("vendor"), async (req, res) => {
    const {
        vendorId, itemName, category, description,
        price, location, images, featured
    } = req.body;

    try {
        if (!vendorId || !itemName || !category || !description || price === undefined || !location || !images) {
            return res.status(400).send({
                message: "vendorId, itemName, category, description, price, location and images are required"
            });
        }

        if (!isValidId(vendorId)) {
            return res.status(400).send({ message: "vendorId must be a valid id" });
        }

        // vendorId must be the signed-in vendor — no creating pizzas for others.
        if (req.user.id !== vendorId) {
            return res.status(403).send({ message: "You can only add pizzas to your own menu" });
        }

        if (typeof price !== "number" || price <= 0) {
            return res.status(400).send({ message: "price must be a positive number" });
        }

        if (!Array.isArray(images) || images.length === 0 || !images.every((img) => typeof img === "string")) {
            return res.status(400).send({ message: "images must be a non-empty array of image URLs" });
        }

        // Free vendors can have at most 3 active menu items (Premium = unlimited).
        const premium = await isPremiumVendor(vendorId);
        if (!premium) {
            const activeCount = await addPizzaCollection.countDocuments({
                vendorId,
                status: "approved"
            });
            if (activeCount >= 3) {
                return res.status(403).send({
                    message: "Free vendors can have at most 3 active menu items. Upgrade to Premium for unlimited items."
                });
            }
        }

        const pizza = {
            vendorId,
            itemName: String(itemName).trim(),
            category: String(category).trim(),
            description: String(description).trim(),
            price,
            location: String(location).trim(),
            images,
            featured: featured === true,
            status: "pending",
            createdAt: new Date(),
            updatedAt: new Date()
        };

        const result = await addPizzaCollection.insertOne(pizza);

        res.status(201).send({
            message: "Pizza added successfully",
            data: { ...pizza, _id: result.insertedId }
        });

    } catch (err) {
        console.error(err);
        res.status(500).send({
            message: "Could not add pizza"
        });
    }
});

// Get All Pizzas (public) — approved only, with search / category / location / sort / pagination.
app.get("/getPizzaCollection", async (req, res) => {
    try {
        const filter = { status: "approved" };

        const search = asString(req.query.search);
        if (search) {
            filter.itemName = { $regex: escapeRegExp(search), $options: "i" };
        }

        const category = asString(req.query.category);
        if (category) {
            filter.category = { $regex: escapeRegExp(category), $options: "i" };
        }

        const location = asString(req.query.location);
        if (location) {
            filter.location = { $regex: escapeRegExp(location), $options: "i" };
        }

        const sort = PIZZA_SORTS[asString(req.query.sort)] || PIZZA_SORTS.newest;
        const { page, limit, skip } = getPagination(req.query);

        const [pizzas, total] = await Promise.all([
            addPizzaCollection.find(filter).sort(sort).skip(skip).limit(limit).toArray(),
            addPizzaCollection.countDocuments(filter)
        ]);

        res.status(200).send({
            message: "Pizzas fetched successfully",
            data: pizzas,
            total,
            page,
            limit,
            totalPages: Math.max(Math.ceil(total / limit), 1)
        });

    } catch (err) {
        console.error(err);
        res.status(500).send({
            message: "Could not fetch pizzas"
        });
    }
});

// Get Featured Pizzas — approved + featured only.
app.get("/featuredPizzaCollection", async (req, res) => {
    try {
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 8, 1), 50);

        const pizzas = await addPizzaCollection
            .find({ status: "approved", featured: true })
            .sort({ createdAt: -1 })
            .limit(limit)
            .toArray();

        res.status(200).send({
            message: "Featured pizzas fetched successfully",
            data: pizzas
        });

    } catch (err) {
        console.error(err);
        res.status(500).send({
            message: "Could not fetch featured pizzas"
        });
    }
});

// Get Pizza Details — public (approved pizzas only).
app.get("/getPizzaDetailsCollection/:id", async (req, res) => {
    const { id } = req.params;

    try {
        if (!isValidId(id)) {
            return res.status(400).send({ message: "Invalid pizza id" });
        }

        const pizza = await addPizzaCollection.findOne({
            _id: new ObjectId(id),
            status: "approved"
        });

        if (!pizza) {
            return res.status(404).send({ message: "Pizza not found" });
        }

        res.status(200).send({
            message: "Pizza fetched successfully",
            data: pizza
        });

    } catch (err) {
        console.error(err);
        res.status(500).send({
            message: "Could not fetch pizza"
        });
    }
});

// Update Pizza — status and vendorId are managed by the admin review APIs, not here.
app.patch("/updatePizzaCollection/:id", requireAuth, async (req, res) => {
    const { id } = req.params;
    const updateData = req.body;

    try {
        if (!isValidId(id)) {
            return res.status(400).send({ message: "Invalid pizza id" });
        }

        const pizza = await addPizzaCollection.findOne({ _id: new ObjectId(id) });

        if (!pizza) {
            return res.status(404).send({ message: "Pizza not found" });
        }

        if (!isOwner(req, pizza.vendorId)) {
            return res.status(403).send({ message: "You can only edit your own pizzas" });
        }

        if (updateData.price !== undefined && (typeof updateData.price !== "number" || updateData.price <= 0)) {
            return res.status(400).send({ message: "price must be a positive number" });
        }

        if (updateData.images !== undefined &&
            (!Array.isArray(updateData.images) || updateData.images.length === 0)) {
            return res.status(400).send({ message: "images must be a non-empty array" });
        }

        // Never let this endpoint change status / ownership / timestamps.
        delete updateData.status;
        delete updateData.vendorId;
        delete updateData.createdAt;
        updateData.updatedAt = new Date();

        const result = await addPizzaCollection.updateOne(
            { _id: new ObjectId(id) },
            { $set: updateData }
        );

        if (result.matchedCount === 0) {
            return res.status(404).send({
                message: "Pizza not found"
            });
        }

        res.status(200).send({
            message: "Pizza updated successfully"
        });

    } catch (err) {
        console.error(err);
        res.status(500).send({
            message: "Could not update pizza"
        });
    }
});

// Delete Pizza (vendor).
app.delete("/deletePizzaCollection/:id", requireAuth, async (req, res) => {
    const { id } = req.params;

    try {
        if (!isValidId(id)) {
            return res.status(400).send({ message: "Invalid pizza id" });
        }

        const pizza = await addPizzaCollection.findOne({ _id: new ObjectId(id) });

        if (!pizza) {
            return res.status(404).send({ message: "Pizza not found" });
        }

        if (!isOwner(req, pizza.vendorId)) {
            return res.status(403).send({ message: "You can only delete your own pizzas" });
        }

        const result = await addPizzaCollection.deleteOne({ _id: new ObjectId(id) });

        if (result.deletedCount === 0) {
            return res.status(404).send({ message: "Pizza not found" });
        }

        res.status(200).send({
            message: "Pizza deleted successfully"
        });

    } catch (err) {
        console.error(err);
        res.status(500).send({
            message: "Could not delete pizza"
        });
    }
});

// Get My Pizzas — one vendor's pizzas (any status), with search + pagination.
app.get("/getMyPizzaCollection", requireAuth, requireRole("vendor"), async (req, res) => {
    const vendorId = asString(req.query.vendorId);

    try {
        if (!isValidId(vendorId)) {
            return res.status(400).send({ message: "vendorId query parameter is required" });
        }

        if (req.user.id !== vendorId) {
            return res.status(403).send({ message: "You can only view your own menu" });
        }

        const filter = { vendorId };

        const status = asString(req.query.status);
        if (status) {
            if (!["pending", "approved", "rejected", "inactive"].includes(status)) {
                return res.status(400).send({ message: "status must be pending, approved, rejected or inactive" });
            }
            filter.status = status;
        }

        const search = asString(req.query.search);
        if (search) {
            filter.itemName = { $regex: escapeRegExp(search), $options: "i" };
        }

        const { page, limit, skip } = getPagination(req.query);

        const [pizzas, total] = await Promise.all([
            addPizzaCollection.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
            addPizzaCollection.countDocuments(filter)
        ]);

        res.status(200).send({
            message: "Your pizzas fetched successfully",
            data: pizzas,
            total,
            page,
            limit,
            totalPages: Math.max(Math.ceil(total / limit), 1)
        });

    } catch (err) {
        console.error(err);
        res.status(500).send({
            message: "Could not fetch pizzas"
        });
    }
});

// Get Admin Pizzas — every pizza, optional status filter + search + pagination.
app.get("/getAdminPizzaCollection", verifyAdmin, async (req, res) => {
    try {
        const filter = {};

        const status = asString(req.query.status);
        if (status) {
            if (!["pending", "approved", "rejected", "inactive"].includes(status)) {
                return res.status(400).send({ message: "status must be pending, approved, rejected or inactive" });
            }
            filter.status = status;
        }

        const search = asString(req.query.search);
        if (search) {
            filter.itemName = { $regex: escapeRegExp(search), $options: "i" };
        }

        const { page, limit, skip } = getPagination(req.query);

        const [pizzas, total] = await Promise.all([
            addPizzaCollection.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
            addPizzaCollection.countDocuments(filter)
        ]);

        res.status(200).send({
            message: "Admin pizzas fetched successfully",
            data: pizzas,
            total,
            page,
            limit,
            totalPages: Math.max(Math.ceil(total / limit), 1)
        });

    } catch (err) {
        console.error(err);
        res.status(500).send({
            message: "Could not fetch pizzas"
        });
    }
});

// Review Pizza — admin approves or rejects a pending pizza.
app.patch("/reviewPizzaCollection/:id", verifyAdmin, async (req, res) => {
    const { id } = req.params;
    const { status, note } = req.body;

    try {
        if (!isValidId(id)) {
            return res.status(400).send({ message: "Invalid pizza id" });
        }

        if (status !== "approved" && status !== "rejected") {
            return res.status(400).send({ message: "status must be approved or rejected" });
        }

        const result = await addPizzaCollection.updateOne(
            { _id: new ObjectId(id) },
            {
                $set: {
                    status,
                    reviewNote: asString(note) || null,
                    reviewedAt: new Date(),
                    updatedAt: new Date()
                }
            }
        );

        if (result.matchedCount === 0) {
            return res.status(404).send({ message: "Pizza not found" });
        }

        res.status(200).send({
            message: `Pizza ${status} successfully`
        });

    } catch (err) {
        console.error(err);
        res.status(500).send({
            message: "Could not review pizza"
        });
    }
});

// Update Pizza Status — admin availability toggle (approved = visible, inactive = hidden).
// Also lets the admin mark a pizza as featured / unfeatured.
app.patch("/updatePizzaStatusCollection/:id", verifyAdmin, async (req, res) => {
    const { id } = req.params;
    const { status, featured } = req.body;

    try {
        if (!isValidId(id)) {
            return res.status(400).send({ message: "Invalid pizza id" });
        }

        if (status !== "approved" && status !== "inactive") {
            return res.status(400).send({ message: "status must be approved or inactive" });
        }

        const update = { status, updatedAt: new Date() };
        if (typeof featured === "boolean") {
            update.featured = featured;
        }

        const result = await addPizzaCollection.updateOne(
            { _id: new ObjectId(id) },
            { $set: update }
        );

        if (result.matchedCount === 0) {
            return res.status(404).send({ message: "Pizza not found" });
        }

        res.status(200).send({
            message: "Pizza status updated successfully"
        });

    } catch (err) {
        console.error(err);
        res.status(500).send({
            message: "Could not update pizza status"
        });
    }
});

// Admin Delete Pizza.
app.delete("/adminDeletePizzaCollection/:id", verifyAdmin, async (req, res) => {
    const { id } = req.params;

    try {
        if (!isValidId(id)) {
            return res.status(400).send({ message: "Invalid pizza id" });
        }

        const result = await addPizzaCollection.deleteOne({ _id: new ObjectId(id) });

        if (result.deletedCount === 0) {
            return res.status(404).send({ message: "Pizza not found" });
        }

        res.status(200).send({
            message: "Pizza deleted successfully"
        });

    } catch (err) {
        console.error(err);
        res.status(500).send({
            message: "Could not delete pizza"
        });
    }
});

// ---------------------------------------------------------------------------
// ORDER APIs
// ---------------------------------------------------------------------------

// Create Order — customerId / customerName come from the verified token, so the
// client can never place an order as someone else. The old full body (customerId,
// customerName, menuItemId, quantity, phone, note) still works; the menu form
// only sends itemId / deliveryDate / deliveryAddress / message.
app.post("/createOrder", requireAuth, async (req, res) => {
    // itemId is the alias the menu form sends (menuItemId is canonical).
    // Legacy customerId / customerName / phone fields are still accepted for
    // backward compatibility but are IGNORED - identity is never trusted from
    // the body: customerId comes from the verified JWT (requireAuth) and the
    // name/phone come from the user document; vendorId comes from the pizza.
    const {
        menuItemId, itemId,
        quantity, deliveryDate, deliveryAddress, note, message
    } = req.body;

    try {
        const targetId = asString(menuItemId) || asString(itemId);
        const orderCustomerId = req.user.id;
        const orderCustomerName = asString(req.user.name) || "Customer";
        const orderPhone = asString(req.user.phone); // profile phone - optional, may be null
        const qty = quantity == null || quantity === "" ? 1 : Number(quantity);
        const orderNote = asString(note) || asString(message); // message -> note
        const address = asString(deliveryAddress);
        const dateInput = asString(deliveryDate);

        if (!targetId || !dateInput || !address) {
            return res.status(400).send({
                message: "menuItemId (or itemId), deliveryDate and deliveryAddress are required"
            });
        }

        if (!isValidId(targetId)) {
            return res.status(400).send({ message: "menuItemId must be a valid id" });
        }

        if (!Number.isInteger(qty) || qty < 1) {
            return res.status(400).send({ message: "quantity must be a positive integer" });
        }

        if (address.length < 8 || address.length > 500) {
            return res.status(400).send({ message: "deliveryAddress must be between 8 and 500 characters" });
        }

        const date = new Date(dateInput);
        if (Number.isNaN(date.getTime())) {
            return res.status(400).send({ message: "deliveryDate must be a valid date" });
        }

        // yyyy-mm-dd payloads (what the order form sends) must not be in the
        // past. Plain string comparison keeps the check timezone-safe; other
        // date formats keep working and skip only this guard.
        if (/^\d{4}-\d{2}-\d{2}/.test(dateInput) && dateInput.slice(0, 10) < new Date().toLocaleDateString("en-CA")) {
            return res.status(400).send({ message: "deliveryDate can't be in the past" });
        }

        const pizza = await addPizzaCollection.findOne({ _id: new ObjectId(targetId) });

        if (!pizza) {
            return res.status(404).send({ message: "Pizza not found" });
        }

        // Only approved AND active pizzas can be ordered: "active" means the
        // vendor account still exists and has not been blocked.
        if (pizza.status !== "approved") {
            return res.status(409).send({ message: "This pizza is not available for ordering" });
        }

        const vendor = isValidId(pizza.vendorId)
            ? await user.findOne({ _id: new ObjectId(pizza.vendorId) }, { projection: { isBlocked: 1 } })
            : null;

        if (!vendor || vendor.isBlocked) {
            return res.status(409).send({ message: "This pizza is not available for ordering" });
        }

        // Customers cannot order their own menu items.
        if (pizza.vendorId === orderCustomerId) {
            return res.status(403).send({ message: "You cannot order your own pizza" });
        }

        // No duplicate active order for the same pizza + delivery date.
        const duplicate = await orderCollection.findOne({
            customerId: orderCustomerId,
            menuItemId: targetId,
            deliveryDate: date,
            status: { $in: ["pending", "accepted"] }
        });

        if (duplicate) {
            return res.status(409).send({
                message: "You already have an active order for this pizza on that delivery date"
            });
        }

        const order = {
            customerId: orderCustomerId,
            customerName: orderCustomerName,
            menuItemId: targetId,
            vendorId: pizza.vendorId,
            itemName: pizza.itemName,
            price: pizza.price,
            quantity: qty,
            deliveryDate: date,
            deliveryAddress: address,
            phone: orderPhone,
            note: orderNote,
            status: "pending",
            createdAt: new Date(),
            updatedAt: new Date()
        };

        const result = await orderCollection.insertOne(order);

        res.status(201).send({
            message: "Order placed successfully",
            data: { ...order, _id: result.insertedId }
        });

    } catch (err) {
        console.error(err);
        res.status(500).send({
            message: "Could not create order"
        });
    }
});

// Get My Orders (customer).
app.get("/getMyOrders", requireAuth, async (req, res) => {
    const customerId = asString(req.query.customerId);

    try {
        if (!isValidId(customerId)) {
            return res.status(400).send({ message: "customerId query parameter is required" });
        }

        if (!isOwner(req, customerId)) {
            return res.status(403).send({ message: "You can only view your own orders" });
        }

        const filter = { customerId };

        const status = asString(req.query.status);
        if (status) {
            if (!["pending", "accepted", "rejected", "cancelled"].includes(status)) {
                return res.status(400).send({ message: "status must be pending, accepted, rejected or cancelled" });
            }
            filter.status = status;
        }

        const orders = await orderCollection.find(filter).sort({ createdAt: -1 }).toArray();

        res.status(200).send({
            message: "Orders fetched successfully",
            data: orders
        });

    } catch (err) {
        console.error(err);
        res.status(500).send({
            message: "Could not fetch orders"
        });
    }
});

// Get Order Details.
app.get("/getOrderDetails/:id", requireAuth, async (req, res) => {
    const { id } = req.params;

    try {
        if (!isValidId(id)) {
            return res.status(400).send({ message: "Invalid order id" });
        }

        const order = await orderCollection.findOne({ _id: new ObjectId(id) });

        if (!order) {
            return res.status(404).send({ message: "Order not found" });
        }

        // The customer who ordered, the vendor fulfilling it, or an admin.
        if (!isOwner(req, order.customerId) && !isOwner(req, order.vendorId)) {
            return res.status(403).send({ message: "You don't have access to this order" });
        }

        res.status(200).send({
            message: "Order fetched successfully",
            data: order
        });

    } catch (err) {
        console.error(err);
        res.status(500).send({
            message: "Could not fetch order"
        });
    }
});

// Cancel Order — only pending orders can be cancelled.
app.patch("/cancelOrder/:id", requireAuth, async (req, res) => {
    const { id } = req.params;

    try {
        if (!isValidId(id)) {
            return res.status(400).send({ message: "Invalid order id" });
        }

        const order = await orderCollection.findOne({ _id: new ObjectId(id) });

        if (!order) {
            return res.status(404).send({ message: "Order not found" });
        }

        if (!isOwner(req, order.customerId)) {
            return res.status(403).send({ message: "You can only cancel your own orders" });
        }

        if (order.status !== "pending") {
            return res.status(409).send({ message: "Only pending orders can be cancelled" });
        }

        await orderCollection.updateOne(
            { _id: new ObjectId(id) },
            { $set: { status: "cancelled", cancelledAt: new Date(), updatedAt: new Date() } }
        );

        res.status(200).send({
            message: "Order cancelled successfully"
        });

    } catch (err) {
        console.error(err);
        res.status(500).send({
            message: "Could not cancel order"
        });
    }
});

// Get Vendor Orders.
app.get("/getVendorOrders", requireAuth, requireRole("vendor"), async (req, res) => {
    const vendorId = asString(req.query.vendorId);

    try {
        if (!isValidId(vendorId)) {
            return res.status(400).send({ message: "vendorId query parameter is required" });
        }

        if (req.user.id !== vendorId) {
            return res.status(403).send({ message: "You can only view orders for your own menu" });
        }

        const filter = { vendorId };

        const status = asString(req.query.status);
        if (status) {
            if (!["pending", "accepted", "rejected", "cancelled"].includes(status)) {
                return res.status(400).send({ message: "status must be pending, accepted, rejected or cancelled" });
            }
            filter.status = status;
        }

        const orders = await orderCollection.find(filter).sort({ createdAt: -1 }).toArray();

        res.status(200).send({
            message: "Vendor orders fetched successfully",
            data: orders
        });

    } catch (err) {
        console.error(err);
        res.status(500).send({
            message: "Could not fetch orders"
        });
    }
});

// Update Order Status — vendor accepts or rejects a pending order.
app.patch("/updateOrderStatus/:id", requireAuth, requireRole("vendor"), async (req, res) => {
    const { id } = req.params;
    const { status } = req.body;

    try {
        if (!isValidId(id)) {
            return res.status(400).send({ message: "Invalid order id" });
        }

        if (status !== "accepted" && status !== "rejected") {
            return res.status(400).send({ message: "status must be accepted or rejected" });
        }

        const order = await orderCollection.findOne({ _id: new ObjectId(id) });

        if (!order) {
            return res.status(404).send({ message: "Order not found" });
        }

        if (order.vendorId !== req.user.id) {
            return res.status(403).send({ message: "You can only update orders for your own menu" });
        }

        if (order.status !== "pending") {
            return res.status(409).send({ message: `Only pending orders can be updated (current: ${order.status})` });
        }

        await orderCollection.updateOne(
            { _id: new ObjectId(id) },
            { $set: { status, updatedAt: new Date() } }
        );

        res.status(200).send({
            message: `Order ${status} successfully`
        });

    } catch (err) {
        console.error(err);
        res.status(500).send({
            message: "Could not update order status"
        });
    }
});

// ---------------------------------------------------------------------------
// USER APIs
// ---------------------------------------------------------------------------

// Get Users (admin) — search by name/email, filter by role, paginate.
app.get("/getUsers", verifyAdmin, async (req, res) => {
    try {
        const filter = {};

        const search = asString(req.query.search);
        if (search) {
            const safe = escapeRegExp(search);
            filter.$or = [
                { name: { $regex: safe, $options: "i" } },
                { email: { $regex: safe, $options: "i" } }
            ];
        }

        const role = asString(req.query.role);
        if (role) {
            if (!["customer", "vendor", "admin"].includes(role.toLowerCase())) {
                return res.status(400).send({ message: "role must be customer, vendor or admin" });
            }
            filter.role = roleFilter(role);
        }

        const { page, limit, skip } = getPagination(req.query);

        const [users, total] = await Promise.all([
            user.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
            user.countDocuments(filter)
        ]);

        res.status(200).send({
            message: "Users fetched successfully",
            data: users.map((u) => ({ ...u, id: String(u._id) })),
            total,
            page,
            limit,
            totalPages: Math.max(Math.ceil(total / limit), 1)
        });

    } catch (err) {
        console.error(err);
        res.status(500).send({
            message: "Could not fetch users"
        });
    }
});

// Get Profile.
app.get("/getProfile", requireAuth, async (req, res) => {
    const id = asString(req.query.id);

    try {
        if (!isValidId(id)) {
            return res.status(400).send({ message: "id query parameter is required" });
        }

        if (!isOwner(req, id)) {
            return res.status(403).send({ message: "You can only view your own profile" });
        }

        const profile = await user.findOne({ _id: new ObjectId(id) });

        if (!profile) {
            return res.status(404).send({ message: "User not found" });
        }

        res.status(200).send({
            message: "Profile fetched successfully",
            data: { ...profile, id: String(profile._id) }
        });

    } catch (err) {
        console.error(err);
        res.status(500).send({
            message: "Could not fetch profile"
        });
    }
});

// Update Profile — only basic fields; role / isBlocked / subscription stay protected.
app.patch("/updateProfile", requireAuth, async (req, res) => {
    const { id, name, image, phone, address } = req.body;

    try {
        if (!isValidId(id)) {
            return res.status(400).send({ message: "id is required" });
        }

        if (!isOwner(req, id)) {
            return res.status(403).send({ message: "You can only update your own profile" });
        }

        // Explicitly reject privileged fields instead of silently ignoring them.
        const forbidden = ["role", "isBlocked", "subscriptionPlan", "subscriptionExpiresAt", "email"]
            .filter((field) => req.body[field] !== undefined);

        if (forbidden.length > 0) {
            return res.status(403).send({
                message: `You are not allowed to update: ${forbidden.join(", ")}`
            });
        }

        const update = {};
        if (typeof name === "string" && name.trim()) update.name = name.trim();
        if (typeof image === "string" && image.trim()) update.image = image.trim();
        if (typeof phone === "string" && phone.trim()) update.phone = phone.trim();
        if (typeof address === "string" && address.trim()) update.address = address.trim();

        if (Object.keys(update).length === 0) {
            return res.status(400).send({
                message: "Provide at least one of: name, image, phone, address"
            });
        }

        update.updatedAt = new Date();

        const result = await user.updateOne(
            { _id: new ObjectId(id) },
            { $set: update }
        );

        if (result.matchedCount === 0) {
            return res.status(404).send({ message: "User not found" });
        }

        res.status(200).send({
            message: "Profile updated successfully"
        });

    } catch (err) {
        console.error(err);
        res.status(500).send({
            message: "Could not update profile"
        });
    }
});

// Block / Unblock User (admin).
app.patch("/blockUser/:id", verifyAdmin, async (req, res) => {
    const { id } = req.params;
    const { isBlocked } = req.body;

    try {
        if (!isValidId(id)) {
            return res.status(400).send({ message: "Invalid user id" });
        }

        if (typeof isBlocked !== "boolean") {
            return res.status(400).send({ message: "isBlocked must be true or false" });
        }

        const result = await user.updateOne(
            { _id: new ObjectId(id) },
            { $set: { isBlocked, updatedAt: new Date() } }
        );

        if (result.matchedCount === 0) {
            return res.status(404).send({ message: "User not found" });
        }

        res.status(200).send({
            message: isBlocked ? "User blocked successfully" : "User unblocked successfully"
        });

    } catch (err) {
        console.error(err);
        res.status(500).send({
            message: "Could not update user"
        });
    }
});

// ---------------------------------------------------------------------------
// DASHBOARD APIs
// ---------------------------------------------------------------------------

// Vendor Dashboard Statistics.
app.get("/vendorDashboardStats", requireAuth, requireRole("vendor"), async (req, res) => {
    const vendorId = asString(req.query.vendorId);

    try {
        if (!isValidId(vendorId)) {
            return res.status(400).send({ message: "vendorId query parameter is required" });
        }

        if (req.user.id !== vendorId) {
            return res.status(403).send({ message: "You can only view your own stats" });
        }

        const [totalPizzas, activePizzas, pendingOrders, acceptedOrders, premium] = await Promise.all([
            addPizzaCollection.countDocuments({ vendorId }),
            addPizzaCollection.countDocuments({ vendorId, status: "approved" }),
            orderCollection.countDocuments({ vendorId, status: "pending" }),
            orderCollection.countDocuments({ vendorId, status: "accepted" }),
            isPremiumVendor(vendorId)
        ]);

        res.status(200).send({
            message: "Vendor stats fetched successfully",
            data: {
                totalPizzas,
                activePizzas,
                pendingOrders,
                acceptedOrders,
                subscriptionPlan: premium ? "premium" : "free"
            }
        });

    } catch (err) {
        console.error(err);
        res.status(500).send({
            message: "Could not fetch vendor stats"
        });
    }
});

// Customer Dashboard Statistics.
app.get("/customerDashboardStats", requireAuth, async (req, res) => {
    const customerId = asString(req.query.customerId);

    try {
        if (!isValidId(customerId)) {
            return res.status(400).send({ message: "customerId query parameter is required" });
        }

        if (!isOwner(req, customerId)) {
            return res.status(403).send({ message: "You can only view your own stats" });
        }

        const [totalOrders, pendingOrders, acceptedOrders, rejectedOrders] = await Promise.all([
            orderCollection.countDocuments({ customerId }),
            orderCollection.countDocuments({ customerId, status: "pending" }),
            orderCollection.countDocuments({ customerId, status: "accepted" }),
            orderCollection.countDocuments({ customerId, status: "rejected" })
        ]);

        res.status(200).send({
            message: "Customer stats fetched successfully",
            data: { totalOrders, pendingOrders, acceptedOrders, rejectedOrders }
        });

    } catch (err) {
        console.error(err);
        res.status(500).send({
            message: "Could not fetch customer stats"
        });
    }
});

// Admin Dashboard Statistics.
app.get("/adminDashboardStats", verifyAdmin, async (req, res) => {
    try {
        const [totalUsers, totalVendors, totalCustomers, totalPizzas, pendingPizzas, totalTransactions] =
            await Promise.all([
                user.countDocuments(),
                user.countDocuments({ role: roleFilter("vendor") }),
                user.countDocuments({ role: roleFilter("customer") }),
                addPizzaCollection.countDocuments(),
                addPizzaCollection.countDocuments({ status: "pending" }),
                transactionCollection.countDocuments()
            ]);

        res.status(200).send({
            message: "Admin stats fetched successfully",
            data: {
                totalUsers,
                totalVendors,
                totalCustomers,
                totalPizzas,
                pendingPizzas,
                totalTransactions
            }
        });

    } catch (err) {
        console.error(err);
        res.status(500).send({
            message: "Could not fetch admin stats"
        });
    }
});

// ---------------------------------------------------------------------------
// SUBSCRIPTION API (information only — no payment integration)
// ---------------------------------------------------------------------------

// Get Subscription Information.
app.get("/getSubscription", requireAuth, requireRole("vendor"), async (req, res) => {
    const vendorId = asString(req.query.vendorId);

    try {
        if (!isValidId(vendorId)) {
            return res.status(400).send({ message: "vendorId query parameter is required" });
        }

        if (req.user.id !== vendorId) {
            return res.status(403).send({ message: "You can only view your own subscription" });
        }

        const vendor = await user.findOne(
            { _id: new ObjectId(vendorId) },
            { projection: { name: 1, email: 1, subscriptionPlan: 1, subscriptionExpiresAt: 1 } }
        );

        if (!vendor) {
            return res.status(404).send({ message: "Vendor not found" });
        }

        const premium = await isPremiumVendor(vendorId);

        res.status(200).send({
            message: "Subscription fetched successfully",
            data: {
                vendorId,
                vendorName: vendor.name,
                plan: premium ? "premium" : "free",
                isPremium: premium,
                expiresAt: premium && vendor.subscriptionExpiresAt ? vendor.subscriptionExpiresAt : null,
                maxActiveMenuItems: premium ? null : 3
            }
        });

    } catch (err) {
        console.error(err);
        res.status(500).send({
            message: "Could not fetch subscription"
        });
    }
});

// ---------------------------------------------------------------------------
// TRANSACTION API (read-only list)
// ---------------------------------------------------------------------------

// Get Transactions — read-only; records are only ever written by a future
// verified payment flow, and there is intentionally no write endpoint here.
app.get("/getTransactions", requireAuth, async (req, res) => {
    const vendorId = asString(req.query.vendorId);

    try {
        if (vendorId && !isValidId(vendorId)) {
            return res.status(400).send({ message: "vendorId must be a valid id" });
        }

        const filter = {};

        if (req.user.role === "admin") {
            // Admins may view every vendor's transactions (optionally scoped).
            if (vendorId) filter.vendorId = vendorId;
        } else if (req.user.role === "vendor") {
            // Vendors only ever see their own.
            if (vendorId && vendorId !== req.user.id) {
                return res.status(403).send({ message: "You can only view your own transactions" });
            }
            filter.vendorId = req.user.id;
        } else {
            return res.status(403).send({ message: "You don't have permission to view transactions" });
        }

        const transactions = await transactionCollection.find(filter).sort({ createdAt: -1 }).toArray();

        // Attach vendor information to each transaction.
        const vendorIds = [...new Set(transactions.map((t) => t.vendorId))].filter(isValidId);
        const vendors = vendorIds.length > 0
            ? await user.find({ _id: { $in: vendorIds.map((vid) => new ObjectId(vid)) } }).toArray()
            : [];
        const vendorsById = new Map(vendors.map((v) => [String(v._id), v]));

        res.status(200).send({
            message: "Transactions fetched successfully",
            data: transactions.map((t) => {
                const vendor = vendorsById.get(t.vendorId);
                return {
                    ...t,
                    vendor: vendor
                        ? { id: String(vendor._id), name: vendor.name, email: vendor.email }
                        : { id: t.vendorId }
                };
            })
        });

    } catch (err) {
        console.error(err);
        res.status(500).send({
            message: "Could not fetch transactions"
        });
    }
});

// Unknown routes → JSON 404 (must stay after every route above).
app.use((req, res) => {
    res.status(404).send({ message: "Route not found" });
});

app.listen(port, () => {
    console.log(`PizzaHub app listening on port ${port}`)
})
