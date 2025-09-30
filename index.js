const express = require("express");
const bodyParser = require("body-parser");
const fetch = require("node-fetch");
const crypto = require("crypto");
const admin = require("firebase-admin");
require("dotenv").config();

const app = express();
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));

// 🔥 Firebase Admin init (Firestore connect)
const serviceAccount = require("./serviceAccountKey.json"); // tum apna Firebase service account key yahan rakho
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});
const db = admin.firestore();

// JazzCash credentials
const MERCHANT_ID = process.env.MERCHANT_ID;
const PASSWORD = process.env.PASSWORD;
const INTEGRITY_SALT = process.env.INTEGRITY_SALT;
const RETURN_URL = process.env.RETURN_URL; // ye tum render ka hosted URL + /returnUrl hoga

// Helper function to generate SecureHash
function computeHash(fields) {
  const ppFields = Object.keys(fields)
    .filter((k) => k.startsWith("pp_") && fields[k])
    .sort();
  const concatenatedValues = ppFields.map((k) => fields[k]).join("&");
  const message = `${INTEGRITY_SALT}&${concatenatedValues}`;

  const hmac = crypto.createHmac("sha256", INTEGRITY_SALT);
  hmac.update(message, "utf8");
  return hmac.digest("hex");
}

// 🔹 Create Payment
app.post("/createPayment", async (req, res) => {
  try {
    const { amount, workerId } = req.body;
    if (!amount || !workerId) {
      return res.status(400).json({ error: "Missing params" });
    }

    const orderId = `ORD-${Date.now()}`;
    const now = new Date();
    const txnDateTime = now.toISOString().replace(/[-:T.Z]/g, "").slice(0, 14); // format yyyymmddhhmmss

    const payload = {
      pp_Version: "1.1",
      pp_TxnType: "MWALLET",
      pp_Language: "EN",
      pp_MerchantID: MERCHANT_ID,
      pp_Password: PASSWORD,
      pp_Amount: (amount * 100).toString(), // JazzCash amount = paisa, not rupees
      pp_TxnCurrency: "PKR",
      pp_TxnRefNo: orderId,
      pp_TxnDateTime: txnDateTime,
      pp_BillReference: "billRef",
      pp_Description: "Wallet deposit",
      pp_ReturnURL: RETURN_URL,
    };

    payload.pp_SecureHash = computeHash(payload);

    // Send to JazzCash Hosted Checkout
    const jazzcashEndpoint =
      "https://sandbox.jazzcash.com.pk/CustomerPortal/transactionmanagement/merchantform/";

    res.json({
      paymentUrl: jazzcashEndpoint,
      params: payload, // Flutter app will POST these to WebView
      orderId,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

// 🔹 Return URL (JazzCash calls this after payment)
app.post("/returnUrl", async (req, res) => {
  try {
    const data = req.body;
    console.log("JazzCash Response:", data);

    const orderId = data["pp_TxnRefNo"];
    const status = data["pp_ResponseCode"];
    const amount = parseInt(data["pp_Amount"]) / 100;

    if (status === "000") {
      // success
      const txSnap = await db.collection("transactions").doc(orderId).get();
      const workerId = txSnap.exists ? txSnap.data().workerId : null;

      if (workerId) {
        await db.collection("workers").doc(workerId).update({
          walletBalance: admin.firestore.FieldValue.increment(amount),
        });

        await db.collection("wallet_logs").add({
          workerId,
          amount,
          action: "credit",
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
          orderId,
        });
      }

      await db.collection("transactions").doc(orderId).set(
        {
          status: "success",
          jazzcashPayload: data,
        },
        { merge: true }
      );
    } else {
      await db.collection("transactions").doc(orderId).set(
        {
          status: "failed",
          jazzcashPayload: data,
        },
        { merge: true }
      );
    }

    res.send("<h3>Payment processed. You may close this window.</h3>");
  } catch (err) {
    console.error(err);
    res.status(500).send("Error in returnUrl");
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on ${PORT}`));
