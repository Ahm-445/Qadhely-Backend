const cors = require("cors")

// filtered: an unset FRONTEND_URL would otherwise put undefined in the list
const allowedOrigins = [
	process.env.FRONTEND_URL,
	"http://localhost:8081"
].filter(Boolean)


const corsOptions = {

	origin: allowedOrigins,

	// PATCH is what the app uses to modify an item and to mark it found (US 14, US 16). A native app
	// sends no Origin, so this only matters for a web build: without it its preflight is refused.
	methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],

	allowedHeaders: [
		"Content-Type", 
		"Authorization"],

	credentials: true
}

module.exports = cors(corsOptions)
