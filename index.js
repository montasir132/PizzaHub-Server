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

