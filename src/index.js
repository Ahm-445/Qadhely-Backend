require("dotenv").config();

const PORT = process.env.PORT || 3000;
const IP_ADDRESS = process.env.LOCAL_IP || "localhost";

const express = require("express");
const morgan = require("morgan");
const errorHandler = require("./middleware/errorHandler");

const connectDB = require("./config/db");

const authRoutes = require("./routes/authRoutes");
const devicesRoute = require("./routes/devicesRoute");
const groupRoutes = require("./routes/groupRoutes");
const contactRoutes = require("./routes/contactRoutes");
const catalogRoutes = require("./routes/catalogRoutes");
const accountRoutes = require("./routes/accountRoutes");
const telegramWebhook = require("./webhooks/telegramWebhook");

const User = require("./models/User");



const app = express();

connectDB();




// middleware

const corsMiddleware = require("./middleware/corsConfig");

app.use(corsMiddleware);

app.use(express.json());

app.use("/webhooks/telegram", telegramWebhook);

app.use(morgan("dev"));

// to auth routes 
app.use("/api/auth", authRoutes);

// push tokens: link the phone on login, unlink it on logout
app.use("/api/devices", devicesRoute);

// US 05 — shopping list groups
app.use("/api/groups", groupRoutes);
app.use("/api/contacts", contactRoutes);

// US 12 — product catalog search
app.use("/api/catalog", catalogRoutes);

// US 04 — delete account
app.use("/api/account", accountRoutes);

/*
// comment once done
app.get("/testCreateUser", async (req, res, next) => {
	
	try {

		const user = await User.create({
			handleName: "",
			phoneNumber: "+966555555555"
		});

		console.log(user);

		return res.status(201).json(user);
		
	}
	catch (err) {
		next(err)
	}

});
*/


// health check
app.get("/", (req, res) => {
	console.log(`${req.method} ${req.url} HTTP/${req.httpVersion}`);
	res.json({message: "SWE 381 project API is running"});
});



// global error handler
app.use(errorHandler);

// The database, and the US 12 index that connectDB builds, are ready before the first request is
// answered. connectDB() used to run beside listen(), so a request in that first instant could reach a
// server with no connection. It exits the process when it fails, so nothing listens in that case.
async function start() {

	await connectDB();

	app.listen(PORT, () => {
		console.log(`Server is running on //${IP_ADDRESS}:${PORT}`);
		console.log(`Environment: ${process.env.NODE_ENV}`);
	});
}


start();

