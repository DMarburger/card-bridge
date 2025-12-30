import "dotenv/config";
import express from "express";
import multer from "multer";
import OpenAI from "openai";

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });

const {
  PIPEDRIVE_COMPANY_DOMAIN,
  PIPEDRIVE_API_TOKEN,
  OPENAI_API_KEY,
  OPENAI_MODEL = "gpt-4.1",
  INTAKE_KEY,
  DEFAULT_ACTIVITY_TYPE = "task",
  DEFAULT_DUE_TIME = "09:00"
} = process.env;

if (!PIPEDRIVE_COMPANY_DOMAIN || !PIPEDRIVE_API_TOKEN || !OPENAI_API_KEY || !INTAKE_KEY) {
  console.error("Missing env vars. Check .env for required values.");
  process.exit(1);
}

const openai = new OpenAI({ apiKey: OPENAI_API_KEY });

function pdBase() {
  // Pipedrive tutorial uses: https://{COMPANYDOMAIN}.pipedrive.com/api/v2/...?...api_token=...
  // :contentReference[oaicite:6]{index=6}
  return `https://${PIPEDRIVE_COMPANY_DOMAIN}.pipedrive.com/api/v2`;
}

function clean(obj) {
  if (!obj || typeof obj !== "object") return obj;
  const out = Array.isArray(obj) ? [] : {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    if (typeof v === "string" && v.trim() === "") continue;
    if (Array.isArray(v) && v.length === 0) continue;
    out[k] = (typeof v === "object" && !Array.isArray(v)) ? clean(v) : v;
  }
  return out;
}

async function pdFetch(path, { method = "GET", body } = {}) {
  const url = `${pdBase()}${path}${path.includes("?") ? "&" : "?"}api_token=${encodeURIComponent(PIPEDRIVE_API_TOKEN)}`;
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Pipedrive ${res.status}: ${JSON.stringify(data)}`);
  }
  return data;
}

function yyyymmdd(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function addDays(date, days) {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return d;
}

function mustHaveIntakeKey(req) {
  const key = req.query.key;
  return key && key === INTAKE_KEY;
}

app.get("/health", (req, res) => {
  res.json({ ok: true });
});

app.get("/", (req, res) => {
  // Simple mobile-friendly upload form
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(`<!doctype html>
<html>
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Business Card → Pipedrive</title>
  <style>
    body { font-family: system-ui, Arial; margin: 24px; max-width: 640px; }
    .card { padding: 16px; border: 1px solid #ddd; border-radius: 12px; }
    label { display:block; margin-top: 12px; font-weight: 600; }
    input, textarea, select, button { width: 100%; margin-top: 6px; padding: 10px; font-size: 16px; }
    button { cursor: pointer; font-weight: 700; }
    small { color: #555; }
  </style>
</head>
<body>
  <h2>Business Card → Pipedrive</h2>
  <div class="card">
    <form method="POST" action="/intake" enctype="multipart/form-data">
      <label>Secret key (protects your page)</label>
      <input name="key" placeholder="Paste your INTAKE_KEY here" required />

      <label>Business card photo</label>
      <input type="file" name="card" accept="image/*" capture="environment" required />
      <small>Tip: if iPhone uploads HEIC and it fails, switch Camera settings to “Most Compatible” (JPEG).</small>

      <label>What did you talk about? (optional)</label>
      <textarea name="meeting_notes" rows="5" placeholder="Met at Chamber event. They need help with..."></textarea>

      <label>What Pipedrive email template will you use? (optional)</label>
      <input name="template_name" placeholder="Example: Networking - Intro Template" />

      <label>Follow-up style</label>
      <select name="followup_style">
        <option value="standard">Standard</option>
        <option value="warm">Warm / friendly</option>
        <option value="direct">Direct / concise</option>
      </select>

      <button type="submit">Create in Pipedrive</button>
    </form>
  </div>
</body>
</html>`);
});

async function extractContactFromImage({ imageDataUrl, meetingNotes, templateName, followupStyle }) {
  // Responses API example with input_image is documented/commonly used like this :contentReference[oaicite:7]{index=7}
  const prompt = `
You are extracting contact info from a business card photo.
Return ONLY valid JSON (no markdown, no backticks).

Rules:
- If something is missing/unclear, use "".
- Try hard to correctly detect the person's FULL NAME even if layout is creative.
- Return fields exactly as below.

JSON shape:
{
  "full_name": "",
  "first_name": "",
  "last_name": "",
  "job_title": "",
  "company_name": "",
  "email": "",
  "phone": "",
  "website": "",
  "address": "",
  "linkedin": "",
  "raw_extra": "",
  "followup": {
    "email_subject": "",
    "personalized_opening_line": "",
    "personalized_paragraph": ""
  }
}

Context from user (may be empty):
- meeting_notes: ${JSON.stringify(meetingNotes || "")}
- template_name_the_user_wants_to_use_in_pipedrive: ${JSON.stringify(templateName || "")}
- followup_style: ${JSON.stringify(followupStyle || "standard")}

Email personalization goal:
- Write a personalized opening line + short paragraph using meeting_notes.
- Do NOT claim you did anything you didn't do.
- If meeting_notes is empty, keep it polite and general.
`.trim();

  const resp = await openai.responses.create({
    model: OPENAI_MODEL,
    input: [
      {
        role: "user",
        content: [
          { type: "input_text", text: prompt },
          { type: "input_image", image_url: imageDataUrl }
        ]
      }
    ]
  });

  const text = (resp.output_text || "").trim();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // last-ditch cleanup if the model included stray text
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start) parsed = JSON.parse(text.slice(start, end + 1));
    else throw new Error("Could not parse JSON from AI response.");
  }
  return parsed;
}

async function findOrCreateOrganization(companyName) {
  if (!companyName) return null;

  // Search organizations (similar to persons search) :contentReference[oaicite:8]{index=8}
  const search = await pdFetch(`/organizations/search?term=${encodeURIComponent(companyName)}&fields=name&exact_match=true`);
  const found = search?.data?.items?.[0]?.item;
  if (found?.id) return found.id;

  // Create org: only required field is name :contentReference[oaicite:9]{index=9}
  const created = await pdFetch(`/organizations`, { method: "POST", body: clean({ name: companyName }) });
  return created?.data?.id || null;
}

async function findPersonByEmailOrPhone({ email, phone }) {
  // Persons search supports fields like email/phone/name :contentReference[oaicite:10]{index=10}
  if (email) {
    const s = await pdFetch(`/persons/search?term=${encodeURIComponent(email)}&fields=email&exact_match=true`);
    const found = s?.data?.items?.[0]?.item;
    if (found?.id) return found.id;
  }
  if (phone) {
    const s = await pdFetch(`/persons/search?term=${encodeURIComponent(phone)}&fields=phone&exact_match=true`);
    const found = s?.data?.items?.[0]?.item;
    if (found?.id) return found.id;
  }
  return null;
}

async function createPerson(contact, orgId) {
  const fullName = contact.full_name || `${contact.first_name || ""} ${contact.last_name || ""}`.trim() || "Unknown";

  // v2 Add Person accepts emails/phones arrays of objects with value/primary/label :contentReference[oaicite:11]{index=11}
  const payload = clean({
    name: fullName,
    org_id: orgId || undefined,
    emails: contact.email ? [{ value: contact.email, primary: true, label: "work" }] : undefined,
    phones: contact.phone ? [{ value: contact.phone, primary: true, label: "work" }] : undefined
  });

  const created = await pdFetch(`/persons`, { method: "POST", body: payload });
  return created?.data?.id;
}

async function createActivity({ personId, orgId, subject, type, dueDate, dueTime, publicDescription }) {
  // In Pipedrive API v2, person_id is read-only on activities.
  // We must set the primary person via "participants" instead. :contentReference[oaicite:1]{index=1}
  const payload = clean({
    subject,
    type,
    org_id: orgId || undefined,
    due_date: dueDate,
    due_time: dueTime,
    public_description: publicDescription,
    participants: personId
      ? [
          {
            person_id: personId,
            primary: true
          }
        ]
      : undefined
  });

  const created = await pdFetch(`/activities`, { method: "POST", body: payload });
  return created?.data?.id;
}


app.post("/intake", upload.single("card"), async (req, res) => {
  try {
    const key = req.body.key;
    if (!key || key !== INTAKE_KEY) {
      return res.status(401).send("Wrong secret key.");
    }
    if (!req.file) return res.status(400).send("No image uploaded.");

    const mime = req.file.mimetype || "";
    if (!mime.startsWith("image/")) return res.status(400).send("File must be an image.");

    // OpenAI vision docs commonly support standard formats like PNG/JPEG/WebP :contentReference[oaicite:13]{index=13}
    if (mime.includes("heic") || mime.includes("heif")) {
      return res.status(400).send("HEIC/HEIF not supported in this simple version. Switch iPhone camera to JPEG (Most Compatible) and retry.");
    }

    const b64 = req.file.buffer.toString("base64");
    const imageDataUrl = `data:${mime};base64,${b64}`;

    const meetingNotes = req.body.meeting_notes || "";
    const templateName = req.body.template_name || "";
    const followupStyle = req.body.followup_style || "standard";

    const contact = await extractContactFromImage({ imageDataUrl, meetingNotes, templateName, followupStyle });

    const orgId = await findOrCreateOrganization(contact.company_name);
    let personId = await findPersonByEmailOrPhone({ email: contact.email, phone: contact.phone });
    if (!personId) personId = await createPerson(contact, orgId);

    // Follow-up plan (edit these whenever you want)
    const today = new Date();
    const steps = [
      { offsetDays: 0, subject: "Send follow-up email", type: DEFAULT_ACTIVITY_TYPE, time: DEFAULT_DUE_TIME },
      { offsetDays: 2, subject: "Follow up (call or email)", type: DEFAULT_ACTIVITY_TYPE, time: DEFAULT_DUE_TIME },
      { offsetDays: 7, subject: "Second touch", type: DEFAULT_ACTIVITY_TYPE, time: DEFAULT_DUE_TIME }
    ];

    const emailText =
      `Template to use in Pipedrive: ${templateName || "(choose one)"}\n\n` +
      `Subject idea: ${contact.followup?.email_subject || ""}\n\n` +
      `${contact.followup?.personalized_opening_line || ""}\n\n` +
      `${contact.followup?.personalized_paragraph || ""}\n\n` +
      `Notes you typed:\n${meetingNotes}`;

    const activityIds = [];
    for (const s of steps) {
      const due = addDays(today, s.offsetDays);
      const id = await createActivity({
        personId,
        orgId,
        subject: s.subject,
        type: s.type,
        dueDate: yyyymmdd(due),
        dueTime: s.time,
        publicDescription: emailText
      });
      activityIds.push(id);
    }

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`
      <h2>✅ Done</h2>
      <p><b>Person ID:</b> ${personId}</p>
      <p><b>Org ID:</b> ${orgId || "(none)"}</p>
      <p><b>Created Activities:</b> ${activityIds.filter(Boolean).join(", ")}</p>
      <p>Go to Pipedrive → open the person → you’ll see the follow-up activities with your AI-personalized text inside.</p>
      <p><a href="/?key=${encodeURIComponent(INTAKE_KEY)}">Back</a></p>
    `);
  } catch (err) {
    res.status(500).send(String(err?.message || err));
  }
});

app.listen(process.env.PORT || 3000, () => {
  console.log("Server running.");
});
