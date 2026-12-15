import { SerialPort } from "serialport";
import { ReadlineParser } from "@serialport/parser-readline";
import express from "express";
import http from "http";
import { WebSocketServer, WebSocket } from "ws";
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';
import { exec } from 'child_process';
import { google } from 'googleapis';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const port = 80;

app.use(express.json());
app.use(express.static(__dirname));

// ============================================
// GOOGLE SHEETS CONFIGURATION
// ============================================
const SPREADSHEET_ID = '10DZ5OLIALqArYDnVkjnjvNIV5YBhiNEl1VpZVV5-j6A';
const auth = new google.auth.GoogleAuth({
    keyFile: path.join(__dirname, 'credentials.json'),
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
});
const sheets = google.sheets({ version: 'v4', auth });

const logFilePath = path.join(__dirname, 'restart_log.csv');
const surveyLogPath = path.join(__dirname, 'survey_log.csv');

// Create CSV files with headers if they don't exist
if (!fs.existsSync(logFilePath)) {
    fs.writeFileSync(logFilePath, 'Timestamp,Date,Time,DayOfWeek,Count\n');
}
if (!fs.existsSync(surveyLogPath)) {
    fs.writeFileSync(surveyLogPath, 'Timestamp,LearnedSomething,ConfidenceLevel\n');
}

function getRestartCount() {
    try {
        const data = fs.readFileSync(logFilePath, 'utf8');
        const lines = data.trim().split('\n');
        return lines.length - 1;
    } catch (error) { return 0; }
}

// ============================================
// API ROUTES
// ============================================

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// 1. RESTART LOGGING
app.post('/api/log-restart', async (req, res) => {
    const now = new Date();
    const timestamp = now.toISOString();
    const date = now.toLocaleDateString('en-US');
    const time = now.toLocaleTimeString('en-US', { hour12: true });
    const dayOfWeek = now.toLocaleDateString('en-US', { weekday: 'long' });
    const count = getRestartCount() + 1;

    try {
        // Save to Local CSV
        const logEntry = `${timestamp},"${date}","${time}","${dayOfWeek}",${count}\n`;
        fs.appendFileSync(logFilePath, logEntry);
        console.log(`📝 Local CSV: Restart #${count}`);

        // Sync to Google Sheets
        await sheets.spreadsheets.values.append({
            spreadsheetId: SPREADSHEET_ID,
            range: "'Restart Log'!A:E",
            valueInputOption: 'USER_ENTERED',
            requestBody: { values: [[timestamp, date, time, dayOfWeek, count]] },
        });
        console.log(`📊 Google Sheets: Restart #${count} Synced`);
        res.json({ success: true, count });
    } catch (error) {
        console.error('⚠️ Sync failed:', error.message);
        res.json({ success: true, count, warning: "Sheets sync failed" });
    }
});

// 2. SURVEY LOGGING
app.post('/api/log-survey', async (req, res) => {
    const { learned, confidence } = req.body;
    const timestamp = new Date().toISOString();

    try {
        // Save to Local CSV
        const logEntry = `${timestamp},${learned},${confidence}\n`;
        fs.appendFileSync(surveyLogPath, logEntry);
        console.log(`📝 Local CSV: Survey Received`);

        // Sync to Google Sheets
        await sheets.spreadsheets.values.append({
            spreadsheetId: SPREADSHEET_ID,
            range: "'Survey Responses'!A:C",
            valueInputOption: 'USER_ENTERED',
            requestBody: { values: [[timestamp, learned, confidence]] },
        });
        console.log(`📊 Google Sheets: Survey Synced`);
        res.json({ success: true });
    } catch (error) {
        console.error("Survey sync error:", error.message);
        res.json({ success: true, warning: "Survey sync failed" });
    }
});

// ============================================
// ARDUINO SERIAL & WEBSOCKET (MULTI-SYNC ENABLED)
// ============================================
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

let messageQueue = [];
let arduinoSerial = null;

// Set your connection limit
const MAX_CLIENTS = 2;

async function startSerial() {
    try {
        const ports = await SerialPort.list();
        const arduinoPort = ports.find(p => p.path.includes('/dev/ttyUSB') || p.path.includes('/dev/ttyACM'));

        if (!arduinoPort) {
            console.log("⚠️ No Arduino found. Waiting...");
            setTimeout(startSerial, 5000);
            return;
        }

        arduinoSerial = new SerialPort({ path: arduinoPort.path, baudRate: 9600 });
        const parser = arduinoSerial.pipe(new ReadlineParser({ delimiter: "\n" }));

        console.log(`✅ Connected to Arduino: ${arduinoPort.path}`);

        // WHEN ARDUINO SCANS A CARD
        parser.on("data", (data) => {
            const command = data.trim().toLowerCase();
            let clientsConnected = false;

            // Broadcast the scan to ALL connected screens
            wss.clients.forEach((client) => {
                if (client.readyState === WebSocket.OPEN) {
                    client.send(command);
                    clientsConnected = true;
                }
            });

            if (!clientsConnected) messageQueue.push(command);
        });
    } catch (e) { setTimeout(startSerial, 5000); }
}

wss.on("connection", (ws) => {
    // 1. Enforce the connection limit
    // wss.clients.size includes the newly connected client, so if it's > MAX_CLIENTS, reject it.
    if (wss.clients.size > MAX_CLIENTS) {
        console.log(`⚠️ Connection rejected: Maximum of ${MAX_CLIENTS} devices allowed.`);
        ws.close(1013, "Maximum connections reached. Please try again later.");
        return; // Stop execution so the device doesn't get added to the active loop
    }

    console.log(`📱 Device connected. Total devices: ${wss.clients.size}`);

    while(messageQueue.length > 0) ws.send(messageQueue.shift());

    // WHEN A SCREEN (TABLET OR PI) SENDS A MESSAGE
    ws.on("message", (data) => {
        const message = data.toString().trim();
       
        // 1. Handle Arduino Commands
        if (message === "RESTART") {
            if (arduinoSerial && arduinoSerial.isOpen) {
                const portPath = arduinoSerial.path;
                arduinoSerial.close(() => {
                    exec(`echo "RESTART" > ${portPath}`, () => {
                        setTimeout(startSerial, 500);
                    });
                });
            }
        } else if (arduinoSerial && arduinoSerial.isOpen && !message.includes("{")) {
            // Only write to Arduino if it's plain text, not JSON
            arduinoSerial.write(message + "\n");
        }

        // 2. BROADCAST TO OTHER SCREENS (Syncing)
        wss.clients.forEach((client) => {
            // Send to every screen EXCEPT the one that just clicked the button
            if (client !== ws && client.readyState === WebSocket.OPEN) {
                client.send(message);
            }
        });
    });

    ws.on("close", () => {
        console.log(`📱 Device disconnected. Total devices: ${wss.clients.size}`);
    });
});

server.listen(port, () => {
    console.log(`🚀 Server running at: http://localhost`);
    startSerial();
});
