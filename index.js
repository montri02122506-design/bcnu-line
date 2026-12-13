require('dotenv').config();
const express = require('express');
const line = require('@line/bot-sdk');
const QRCode = require('qrcode');

const app = express();
const port = process.env.PORT || 3000;
const baseUrl = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');

const lineConfig = {
  channelSecret: process.env.LINE_CHANNEL_SECRET,
  channelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN,
};

const client = new line.messagingApi.MessagingApiClient({
  channelAccessToken: lineConfig.channelAccessToken,
});

const students = new Map();
const regSessions = new Map();
const qrTokens = new Map();
const attendanceLogs = [];

async function sendToGoogleSheet(record) {
  const sheetUrl = process.env.GOOGLE_SHEET_WEBHOOK_URL;
  const secret = process.env.GOOGLE_SHEET_SECRET;
  if (!sheetUrl) return;

  const response = await fetch(sheetUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      secret,
      token: record.token,
      userId: record.userId,
      studentId: record.studentId,
      fullName: record.fullName,
      major: record.major,
      direction: record.direction,
      scannedAt: record.scannedAt,
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Google Sheet webhook failed (${response.status}): ${errText}`);
  }
}

app.get('/qr/:token.png', async (req, res) => {
  const item = qrTokens.get(req.params.token);
  if (!item || item.used || Date.now() > item.expiresAt) {
    return res.status(410).send('QR code expired or invalid');
  }
  const payload = JSON.stringify({
    token: req.params.token,
    userId: item.userId,
    direction: item.direction,
  });
  const pngBuffer = await QRCode.toBuffer(payload, { width: 400, margin: 2 });
  res.type('image/png').send(pngBuffer);
});

app.post('/webhook', line.middleware(lineConfig), async (req, res) => {
  try {
    await Promise.all((req.body.events || []).map(handleEvent));
    res.status(200).json({ ok: true });
  } catch (err) {
    console.error('Webhook error:', err);
    res.status(500).end();
  }
});

app.use(express.json());

app.post('/api/scan', async (req, res) => {
  try {
    const { token, userId, direction } = req.body || {};
    if (!token) {
      return res.status(400).json({ ok: false, message: 'Missing token' });
    }

    const item = qrTokens.get(token);
    if (!item) {
      return res.status(404).json({ ok: false, message: 'Token not found' });
    }
    if (item.used) {
      return res.status(409).json({ ok: false, message: 'Token already used' });
    }
    if (Date.now() > item.expiresAt) {
      return res.status(410).json({ ok: false, message: 'Token expired' });
    }
    if (userId && item.userId !== userId) {
      return res.status(400).json({ ok: false, message: 'User mismatch' });
    }

    const finalDirection = direction || item.direction;
    item.used = true;

    const student = students.get(item.userId);
    const timestamp = new Date().toISOString();
    const record = {
      token,
      userId: item.userId,
      studentId: student?.studentId || null,
      fullName: student?.fullName || null,
      major: student?.major || null,
      direction: finalDirection,
      scannedAt: timestamp,
    };
    attendanceLogs.push(record);

    try {
      await sendToGoogleSheet(record);
    } catch (sheetErr) {
      console.error('Google Sheet sync error:', sheetErr);
    }

    if (lineConfig.channelAccessToken) {
      const dirText = finalDirection === 'IN' ? 'เข้าวิทยาลัย' : 'ออกวิทยาลัย';
      await client.pushMessage({
        to: item.userId,
        messages: [
          {
            type: 'text',
            text: `บันทึกการ${dirText}สำเร็จแล้วครับ ✅\nชื่อ: ${student?.fullName || '-'}\nรหัส: ${student?.studentId || '-'}`,
          },
        ],
      });
    }

    return res.status(200).json({ ok: true, data: record });
  } catch (err) {
    console.error('Scan error:', err);
    return res.status(500).json({ ok: false, message: 'Internal server error' });
  }
});

function mainMenuQuickReply() {
  return {
    items: [
      { type: 'action', action: { type: 'postback', label: 'เข้าวิทยาลัย', data: 'dir=IN', displayText: 'เข้าวิทยาลัย' } },
      { type: 'action', action: { type: 'postback', label: 'ออกวิทยาลัย', data: 'dir=OUT', displayText: 'ออกวิทยาลัย' } },
      { type: 'action', action: { type: 'message', label: 'สมัครใหม่', text: 'สมัคร' } },
    ],
  };
}

async function handleEvent(event) {
  const userId = event.source?.userId;
  if (!userId || !event.replyToken) return;

  if (event.type === 'postback') {
    const params = new URLSearchParams(event.postback.data);
    const dir = params.get('dir');
    if (dir === 'IN' || dir === 'OUT') {
      return sendQrForDirection(event.replyToken, userId, dir);
    }
  }

  if (event.type !== 'message' || event.message.type !== 'text') return;
  const msg = event.message.text.trim();

  if (msg === 'เข้า' || msg === 'เข้าวิทยาลัย') {
    return sendQrForDirection(event.replyToken, userId, 'IN');
  }
  if (msg === 'ออก' || msg === 'ออกวิทยาลัย') {
    return sendQrForDirection(event.replyToken, userId, 'OUT');
  }

  if (msg === 'สมัคร' || msg === 'สมัครใช้งาน' || (!students.has(userId) && !regSessions.has(userId))) {
    regSessions.set(userId, { step: 'studentId', data: {} });
    return client.replyMessage({
      replyToken: event.replyToken,
      messages: [
        { type: 'text', text: 'ยินดีต้อนรับสู่ระบบเช็กเข้า-ออกวิทยาลัยครับ\nพิมพ์ "ยกเลิก" ได้ทุกเมื่อ\n\n1/3 กรุณาพิมพ์ รหัสนักศึกษา:' },
      ],
    });
  }

  if (regSessions.has(userId)) {
    if (msg === 'ยกเลิก') {
      regSessions.delete(userId);
      return client.replyMessage({
        replyToken: event.replyToken,
        messages: [{ type: 'text', text: 'ยกเลิกการสมัครแล้วครับ' }],
      });
    }
    return continueRegistration(event.replyToken, userId, msg);
  }

  const student = students.get(userId);
  return client.replyMessage({
    replyToken: event.replyToken,
    messages: [
      {
        type: 'text',
        text: `สวัสดีครับ ${student.fullName} (${student.studentId})\nกดเลือกว่าจะเข้าหรือออกวิทยาลัยได้เลยครับ`,
        quickReply: mainMenuQuickReply(),
      },
    ],
  });
}

async function continueRegistration(replyToken, userId, text) {
  const session = regSessions.get(userId);
  const { step, data } = session;

  if (step === 'studentId') {
    data.studentId = text;
    session.step = 'fullName';
    return client.replyMessage({
      replyToken,
      messages: [{ type: 'text', text: '2/3 กรุณาพิมพ์ ชื่อ-นามสกุล:' }],
    });
  }

  if (step === 'fullName') {
    data.fullName = text;
    session.step = 'major';
    return client.replyMessage({
      replyToken,
      messages: [{ type: 'text', text: '3/3 กรุณาพิมพ์ สาขา / ชั้นปี:' }],
    });
  }

  if (step === 'major') {
    data.major = text;
    students.set(userId, {
      studentId: data.studentId,
      fullName: data.fullName,
      major: data.major,
    });
    regSessions.delete(userId);
    return client.replyMessage({
      replyToken,
      messages: [
        {
          type: 'text',
          text: `สมัครเรียบร้อยแล้วครับ ✅\nรหัส: ${data.studentId}\nชื่อ: ${data.fullName}\nสาขา/ชั้นปี: ${data.major}\n\nต่อไปกดปุ่มด้านล่างเพื่อเลือกเข้าหรือออกวิทยาลัยได้เลยครับ`,
          quickReply: mainMenuQuickReply(),
        },
      ],
    });
  }
}

async function sendQrForDirection(replyToken, userId, direction) {
  const student = students.get(userId);
  if (!student) {
    return client.replyMessage({
      replyToken,
      messages: [{ type: 'text', text: 'คุณยังไม่ได้สมัครใช้งาน กรุณาพิมพ์ "สมัคร" เพื่อกรอกข้อมูลก่อนครับ' }],
    });
  }

  const token = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  const expiresAt = Date.now() + 60 * 1000;
  qrTokens.set(token, { userId, direction, expiresAt, used: false });

  const qrUrl = `${baseUrl}/qr/${token}.png`;
  const label = direction === 'IN' ? 'เข้าวิทยาลัย' : 'ออกวิทยาลัย';

  return client.replyMessage({
    replyToken,
    messages: [
      {
        type: 'text',
        text: `สร้าง QR สำหรับ "${label}" แล้วครับ\n⏳ ใช้ได้ภายใน 1 นาทีเท่านั้น (สถานะยังไม่เปลี่ยนจนกว่าจะแสกนสำเร็จ)`,
      },
      {
        type: 'image',
        originalContentUrl: qrUrl,
        previewImageUrl: qrUrl,
      },
    ],
  });
}

app.listen(port, () => {
  console.log(`Server running on http://localhost:${port}`);
});