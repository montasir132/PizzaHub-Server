import "dotenv/config";
import { MongoClient } from "mongodb";

const { MONGODB_URI, CLIENT_URL = "http://localhost:3000", SEED_VENDOR_NAME, SEED_VENDOR_EMAIL, SEED_VENDOR_PASSWORD } = process.env;

const VENDOR_NAME = (SEED_VENDOR_NAME ?? "").trim();
const VENDOR_EMAIL = (SEED_VENDOR_EMAIL ?? "").trim().toLowerCase();
const VENDOR_PASSWORD = SEED_VENDOR_PASSWORD ?? "";

// ---------------------------------------------------------------------------
// 24 unique pizzas: unique name / image / location / description, realistic
// USD prices, all category "Pizza" (the value the vendor dashboard's PizzaForm
// offers), 15 flagged featured (15 + the 1 existing featured doc = 16, a
// multiple of the carousel's 4/2/1 cards-per-view).
// ---------------------------------------------------------------------------
const img = (id) => `https://images.unsplash.com/${id}?auto=format&fit=crop&w=800&q=80`;

const PIZZAS = [
    {
        itemName: "Pepperoni Supreme",
        description: "Generous layers of cup-and-char pepperoni over a garlic-butter base, finished with aged mozzarella and a dusting of oregano — our best-selling classic.",
        price: 14.99, location: "Gulshan 2, Dhaka", featured: true,
        image: img("photo-1513104890138-7c749659a591"),
    },
    {
        itemName: "Four Cheese Bliss",
        description: "A rich blend of mozzarella, provolone, parmesan and creamy gorgonzola melted over a thin, crisp crust for the ultimate cheese lover's slice.",
        price: 15.5, location: "Banani, Dhaka", featured: true,
        image: img("photo-1565299624946-b28f40a0ae38"),
    },
    {
        itemName: "BBQ Chicken Fiesta",
        description: "Smoky grilled chicken breast tangled with red onion and cilantro in a sweet-tangy barbecue glaze, baked until the edges blister.",
        price: 16.5, location: "Dhanmondi 27, Dhaka", featured: true,
        image: img("photo-1574071318508-1cdbab80d002"),
    },
    {
        itemName: "Veggie Garden Delight",
        description: "A colorful heap of bell peppers, black olives, button mushrooms and ripe tomato on a herbed tomato sauce — light, fresh and satisfying.",
        price: 13.75, location: "Uttara Sector 7, Dhaka", featured: false,
        image: img("photo-1571407970349-bc81e7e96d47"),
    },
    {
        itemName: "Spicy Diavola",
        description: "For heat seekers: spicy beef pepperoni, sliced jalapeños and a chili-oil drizzle over bubbling mozzarella on a fiery tomato base.",
        price: 15.99, location: "Mirpur 10, Dhaka", featured: true,
        image: img("photo-1593560708920-61dd98c46a4e"),
    },
    {
        itemName: "Hawaiian Harmony",
        description: "Sweet pineapple chunks and savory ham baked into melted mozzarella — the polarizing classic we can't stop making.",
        price: 14.25, location: "Bashundhara R/A, Dhaka", featured: true,
        image: img("photo-1604382354936-07c5d9983bd3"),
    },
    {
        itemName: "Meat Lovers Feast",
        description: "Pepperoni, Italian sausage, crumbled beef and smoky bacon piled high for a protein-packed pizza that eats like a meal.",
        price: 18.5, location: "Mohammadpur, Dhaka", featured: true,
        image: img("photo-1595854341625-f33ee10dbf94"),
    },
    {
        itemName: "Truffle Mushroom Royale",
        description: "Wild mushrooms sautéed in garlic butter, shaved parmesan and a whisper of black truffle oil on a white cream base.",
        price: 21.99, location: "Old Dhaka, Lalbagh Road", featured: true,
        image: img("photo-1548369937-47519962c11a"),
    },
    {
        itemName: "Chicken Tikka Masala Pizza",
        description: "Tandoori-spiced chicken tikka, red onion and fresh cilantro in a creamy tomato masala sauce — a local favorite with a Dhaka twist.",
        price: 16.75, location: "Motijheel, Dhaka", featured: true,
        image: img("photo-1528137871618-79d2761e3fd5"),
    },
    {
        itemName: "Peri Peri Chicken",
        description: "Tender chicken tossed in fiery peri peri sauce with roasted peppers and red onion, cooled by a mozzarella blanket.",
        price: 15.75, location: "Badda Link Road, Dhaka", featured: false,
        image: img("photo-1534308983496-4fabb1a015ee"),
    },
    {
        itemName: "Smoked Salmon Dill",
        description: "Delicate smoked salmon, cream cheese ribbons and fresh dill added after the bake, finished with cracked black pepper and lemon zest.",
        price: 19.75, location: "Baridhara J Block, Dhaka", featured: true,
        image: img("photo-1590947132387-155cc02f3212"),
    },
    {
        itemName: "Bacon Cheeseburger Pizza",
        description: "Seasoned ground beef, crispy bacon and sharp cheddar with pickles and a mustard-mayo drizzle — a cheeseburger in pizza form.",
        price: 17.25, location: "Nikunja 2, Dhaka", featured: false,
        image: img("photo-1585238342024-78d387f4a707"),
    },
    {
        itemName: "Paneer Tandoori Pizza",
        description: "Golden cubes of marinated paneer with capsicum and onion in warm tandoori spices over a creamy tomato base.",
        price: 14.75, location: "Pallabi, Dhaka", featured: true,
        image: img("photo-1566843972142-a7fcb70de55a"),
    },
    {
        itemName: "Garlic Prawn Alfredo",
        description: "Plump prawns sizzled with minced garlic in a silky alfredo sauce, layered with mozzarella and finished with parsley.",
        price: 19.5, location: "Farmgate, Dhaka", featured: true,
        image: img("photo-1589187151053-5ec8818e661b"),
    },
    {
        itemName: "Spinach & Feta Greek",
        description: "Wilted spinach, briny feta and kalamata olives with sun-dried tomato on a garlicky olive-oil base.",
        price: 14.49, location: "Elephant Road, Dhaka", featured: false,
        image: img("photo-1573821663912-6df460f9c684"),
    },
    {
        itemName: "Caramelized Onion & Brie",
        description: "Slow-caramelized onions and creamy wedges of brie on a white base, finished with a drizzle of thyme honey.",
        price: 17.99, location: "Green Road, Dhaka", featured: true,
        image: img("photo-1594007654729-407eedc4be65"),
    },
    {
        itemName: "Jalapeño Popper Pizza",
        description: "Cream cheese, cheddar and pickled jalapeños with a crunchy breadcrumb top — all the jalapeño popper flavor, none of the work.",
        price: 15.25, location: "Hatirpuri, Dhaka", featured: false,
        image: img("photo-1621996346565-e3dbc646d9a9"),
    },
    {
        itemName: "Chicken Alfredo Bianco",
        description: "Grilled chicken and mozzarella over a garlic alfredo sauce with a hit of parmesan — no tomato, all comfort.",
        price: 16.99, location: "Kuril Bishwa Road, Dhaka", featured: true,
        image: img("photo-1552539618-7eec9b4d1796"),
    },
    {
        itemName: "Beef Kebab Deluxe",
        description: "Char-grilled kebab-spiced beef, red onion and a cool yogurt drizzle sprinkled with sumac — street-food flavors on a crust.",
        price: 18.25, location: "Rokeya Sarani, Mirpur, Dhaka", featured: true,
        image: img("photo-1541745537411-b8046dc6d66c"),
    },
    {
        itemName: "Wild Mushroom & Thyme",
        description: "An earthy medley of cremini and shiitake mushrooms with garlic butter and fresh thyme on a mozzarella base.",
        price: 16.49, location: "Agargaon, Dhaka", featured: false,
        image: img("photo-1571066811602-716837d681de"),
    },
    {
        itemName: "Tomato Basil Bruschetta",
        description: "Ripe tomato, torn basil and garlic piled on a crisp crust after the bake, finished with balsamic glaze and olive oil.",
        price: 12.99, location: "Sher-e-Bangla Nagar, Dhaka", featured: false,
        image: img("photo-1596701062351-8c2c14d1fdd0"),
    },
    {
        itemName: "Chicken Pesto Garden",
        description: "Basil pesto swirled with grilled chicken, roasted zucchini and cherry tomatoes for a bright, herby slice.",
        price: 16.25, location: "Jatrabari, Dhaka", featured: false,
        image: img("photo-1550547660-d9450f859349"),
    },
    {
        itemName: "Super Supreme Classic",
        description: "The everything pizza: pepperoni, sausage, ham, mushrooms, peppers and olives loaded onto our signature dough.",
        price: 17.75, location: "Bangla Motor, Dhaka", featured: true,
        image: img("photo-1506354666786-959d6d497f1a"),
    },
    {
        itemName: "Double Pepperoni Extraordinaire",
        description: "Two layers of pepperoni — one under the cheese, one over — for maximum crisp edges and maximum flavor.",
        price: 15.49, location: "Kamalapur, Dhaka", featured: false,
        image: img("photo-1565299507177-b0ac66763828"),
    },
];

function fail(msg) {
    console.error(`\nSEED FAILED: ${msg}`);
    process.exit(1);
}

if (!MONGODB_URI) fail("MONGODB_URI is missing. Check your .env file.");
if (!VENDOR_EMAIL) {
    fail(
        "SEED_VENDOR_EMAIL is not set.\n" +
        "  Open pizzahub-server/.env (gitignored) and fill in:\n" +
        "    SEED_VENDOR_EMAIL=...   (the vendor's sign-in email)\n" +
        "  If that account does not exist yet, also set SEED_VENDOR_NAME and\n" +
        "  SEED_VENDOR_PASSWORD (at least 8 characters) so the seed can create\n" +
        "  it through Better Auth. Then run: npm run seed"
    );
}

/** Create (or reuse) the vendor through the app's own Better Auth sign-up endpoint. */
async function ensureVendor() {
    const users = db.collection("user");
    const existing = await users.findOne({ email: VENDOR_EMAIL });
    if (existing) {
        if (existing.role !== "vendor") {
            fail(
                `A user with ${VENDOR_EMAIL} already exists but has role "${existing.role}", not "vendor".\n` +
                "  The seed never modifies existing accounts — use a different SEED_VENDOR_EMAIL\n" +
                "  or change the account's role manually, then re-run."
            );
        }
        console.log(`Vendor: reusing existing account ${VENDOR_EMAIL} (${existing._id})`);
        return String(existing._id);
    }

    // The app must be running so Better Auth can hash/store the password.
    if (!VENDOR_NAME || !VENDOR_PASSWORD) {
        fail(
            `No vendor account exists for ${VENDOR_EMAIL}, and creation needs more credentials.\n` +
            "  Set in pizzahub-server/.env:\n" +
            "    SEED_VENDOR_NAME=...\n" +
            "    SEED_VENDOR_PASSWORD=...   (at least 8 characters)\n" +
            "  then re-run npm run seed."
        );
    }
    if (VENDOR_PASSWORD.length < 8) fail("SEED_VENDOR_PASSWORD must be at least 8 characters (Better Auth's minimum).");
    const url = `${CLIENT_URL.replace(/\/$/, "")}/api/auth/sign-up/email`;
    console.log(`Vendor: creating account via Better Auth (${url}) ...`);
    let res;
    try {
        res = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json", Origin: CLIENT_URL },
            // role is an additional Better Auth field (src/lib/auth.ts).
            body: JSON.stringify({ name: VENDOR_NAME, email: VENDOR_EMAIL, password: VENDOR_PASSWORD, role: "vendor" }),
        });
    } catch (err) {
        fail(
            `Could not reach the app at ${CLIENT_URL} (${err.message}).\n` +
            "  Start it first: cd pizzahub-client && npm run dev   (then re-run npm run seed)"
        );
    }
    const body = await res.json().catch(() => null);
    if (!res.ok) {
        // Never echo the request body/password — only the server's own message.
        const msg = body?.message ?? body?.error ?? `HTTP ${res.status}`;
        fail(`Better Auth sign-up rejected the vendor account: ${msg}`);
    }

    const created = await users.findOne({ email: VENDOR_EMAIL });
    if (!created) fail("Sign-up appeared to succeed but no user document was found — check the app logs.");
    if (created.role !== "vendor") {
        fail(`Vendor was created with role "${created.role}" instead of "vendor" — fix src/lib/auth.ts additionalFields and re-run.`);
    }
    console.log(`Vendor: created ${VENDOR_EMAIL} (${created._id}) with role "vendor"`);
    return String(created._id);
}

/** Insert any missing seed pizzas (identified by their unique itemName). */
async function seedPizzas(vendorId) {
    const pizzas = db.collection("addPizzaCollection");
    let inserted = 0;
    let skipped = 0;
    for (const p of PIZZAS) {
        const exists = await pizzas.findOne({ itemName: p.itemName }, { projection: { _id: 1 } });
        if (exists) {
            skipped++;
            continue;
        }
        const now = new Date();
        await pizzas.insertOne({
            vendorId, // linked to the seeded vendor, as stored by existing docs
            itemName: p.itemName,
            category: "Pizza",
            description: p.description,
            price: p.price,
            location: p.location,
            images: [p.image],
            featured: p.featured,
            status: "approved", // visible on the public menu and, when featured, in Featured
            createdAt: now,
            updatedAt: now,
        });
        inserted++;
    }
    console.log(`Pizzas: ${inserted} inserted, ${skipped} already present (of ${PIZZAS.length} seed items)`);
}

let db;
const client = new MongoClient(MONGODB_URI);
try {
    await client.connect();
} catch (err) {
    fail(`MongoDB connection failed: ${err.message}`);
}
try {
    db = client.db("PizzaHub"); // same database the app and server use
    const vendorId = await ensureVendor();
    await seedPizzas(vendorId);

    const pizzas = db.collection("addPizzaCollection");
    const [total, mine, featured] = await Promise.all([
        pizzas.countDocuments(),
        pizzas.countDocuments({ vendorId }),
        pizzas.countDocuments({ status: "approved", featured: true }),
    ]);
    console.log(`Done. addPizzaCollection: ${total} total, ${mine} owned by the seed vendor, ${featured} approved+featured.`);
    console.log(`Vendor sign-in email: ${VENDOR_EMAIL} (password is in pizzahub-server/.env, not shown).`);
} finally {
    await client.close();
}
