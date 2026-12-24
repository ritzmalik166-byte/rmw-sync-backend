import jwt from "jsonwebtoken";
import dotenv from "dotenv";
import { isSessionActive } from "../services/mobileSession.js";
dotenv.config();

const user_validation_middleware = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    const token = authHeader.split(" ")[1];

    const decoded = jwt.verify(token, process.env.JWT_SECRET); 

    // Mobile app tokens belong to a phone that can be signed out; website tokens carry no session id.
    if (decoded.sid) {
      let active;
      try {
        active = await isSessionActive(decoded.sid, decoded.user_id);
      } catch (error) {
        console.error("Could not check the mobile session: ", error.message);
        return res.status(503).json({ message: "Please try again in a moment." });
      }
      if (!active) return res.status(401).json({ message: "Your session has ended. Please sign in again.", code: "session_ended" });
    }

    req.user = decoded;
    next();
  } catch (error) {
    if (error.name === "TokenExpiredError") return res.status(401).json({ message: "Invalid token", code: "token_expired" });
    console.error("Error validating user: ", error);
    return res.status(401).json({ message: "Invalid token" });
  }
};

export default user_validation_middleware;