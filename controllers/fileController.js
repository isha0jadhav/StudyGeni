// controllers/fileController.js

const File = require('../models/File');
const cloudinary = require('../config/cloudinary');
const fs = require('fs');
const fetch = global.fetch || require('node-fetch'); // use node-fetch@2 for require()

// text extraction libs
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');

// Use Gemini 2.0 flash model
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = 'gemini-2.0-flash'; // requested model

// -------------------- helpers --------------------
async function extractTextFromUrl(url, fileType) {
  try {
    console.log('Downloading for extraction:', url);
    const r = await fetch(url);
    if (!r.ok) {
      console.warn('Download failed status:', r.status, r.statusText);
      return ''; // fallback to metadata
    }
    const arrayBuffer = await r.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    if (fileType === 'pdf') {
      const data = await pdfParse(buffer);
      return data && data.text ? data.text : '';
    }

    if (fileType === 'docx') {
      const res = await mammoth.extractRawText({ buffer });
      return res && res.value ? res.value : '';
    }

    // ppt/pptx extraction not implemented -> fallback
    return '';
  } catch (err) {
    console.warn('Text extraction error:', err.message || err);
    return '';
  }
}

async function callGemini(prompt, generationConfig = { temperature: 0.2, maxOutputTokens: 800 }) {
  if (!GEMINI_API_KEY) throw new Error('Missing GEMINI_API_KEY');

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;

  const body = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig
  };

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  const json = await res.json();
  console.log('Gemini raw:', JSON.stringify(json).slice(0, 1600));

  if (json?.error) {
    console.error('Gemini API error:', json.error);
    throw new Error(json.error.message || 'Gemini API error');
  }

  // robust extraction for common shapes
  const text =
    json?.candidates?.[0]?.content?.parts?.[0]?.text ||
    json?.output?.[0]?.content?.[0]?.text ||
    json?.result?.outputs?.[0]?.content?.[0]?.text ||
    (typeof json?.text === 'string' ? json.text : null) ||
    (json?.candidates?.[0]?.content?.text ? json.candidates[0].content.text : null) ||
    null;

  if (!text) throw new Error('No text in Gemini response');
  return text.trim();
}

// -------------------- controllers --------------------

// Upload file
exports.uploadFile = async (req, res) => {
  try {
    const { title, description, subject } = req.body;
    console.log('Upload:', { title, subject, description }, 'file:', !!req.file);

    if (!title || !subject)
      return res.status(400).json({ success: false, message: 'Please provide title and subject' });

    if (!req.file)
      return res.status(400).json({ success: false, message: 'Please upload a file' });

    const fileExt = req.file.originalname.split('.').pop().toLowerCase();
    const allowedTypes = ['pdf', 'docx', 'ppt', 'pptx'];
    if (!allowedTypes.includes(fileExt)) {
      if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      return res.status(400).json({ success: false, message: 'Invalid file type. Only PDF, DOCX, PPT, PPTX allowed' });
    }

    const result = await cloudinary.uploader.upload(req.file.path, {
      folder: 'studygeni',
      resource_type: 'auto',
      api_key: process.env.CLOUDINARY_API_KEY,
      api_secret: process.env.CLOUDINARY_API_SECRET,
      cloud_name: process.env.CLOUDINARY_CLOUD_NAME
    });

    if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);

    const file = await File.create({
      title,
      description: description || '',
      subject,
      fileUrl: result.secure_url,
      fileType: fileExt === 'pptx' ? 'ppt' : fileExt,
      publicId: result.public_id,
      createdBy: req.user.id
    });

    await file.populate('createdBy', 'name email');

    return res.status(201).json({ success: true, message: 'File uploaded successfully', data: file });
  } catch (error) {
    if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    console.error('Upload error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// Get all files
exports.getAllFiles = async (req, res) => {
  try {
    const files = await File.find().populate('createdBy', 'name email role').sort({ createdAt: -1 });
    res.json({ success: true, count: files.length, data: files });
  } catch (error) {
    console.error('Get files error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// Get single file
exports.getFile = async (req, res) => {
  try {
    const file = await File.findById(req.params.id).populate('createdBy', 'name email role');
    if (!file) return res.status(404).json({ success: false, message: 'File not found' });
    res.json({ success: true, data: file });
  } catch (error) {
    console.error('Get file error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// Generate AI summary for file
exports.getSummary = async (req, res) => {
  try {
    const file = await File.findById(req.params.id);
    if (!file) return res.status(404).json({ success: false, message: 'File not found' });

    // Attempt text extraction for supported types, but tolerate download errors
    const ft = (file.fileType || '').toLowerCase();
    let extracted = '';
    if (['pdf', 'docx'].includes(ft) && file.fileUrl) {
      extracted = await extractTextFromUrl(file.fileUrl, ft);
      if (extracted) {
        extracted = extracted.replace(/\s+/g, ' ').trim();
        if (extracted.length > 40000) extracted = extracted.slice(0, 40000) + '...';
      }
    }

    let prompt = `You are an educational AI assistant. Generate a clear, student-friendly summary.

Title: "${file.title}"
Subject: ${file.subject}
Description: ${file.description || 'Not provided'}`;

    if (extracted) {
      prompt += `

Source content (excerpt):
"""${extracted}"""`;
    } else {
      // IMPORTANT: don't abort — continue using metadata
      prompt += `

Note: Could not extract file text (maybe the file is private). Use the title and description to create the summary.`;
    }

    prompt += `

Please provide:
1) A brief overview (2-3 sentences)
2) Key concepts (bullet points)
3) Important points students should remember
4) Learning objectives

Keep it concise and easy to study.`;

    // call Gemini 2.0 flash
    const summary = await callGemini(prompt, { temperature: 0.2, maxOutputTokens: 800 });

    return res.json({
      success: true,
      data: {
        fileId: file._id,
        title: file.title,
        subject: file.subject,
        summary,
        generatedAt: new Date()
      }
    });
  } catch (err) {
    console.error('Summary generation error:', err.message || err);
    return res.status(500).json({ success: false, message: 'Failed to generate summary. Check server logs.' });
  }
};

// Generate AI quiz for file
exports.getQuiz = async (req, res) => {
  try {
    const file = await File.findById(req.params.id);
    if (!file) return res.status(404).json({ success: false, message: 'File not found' });

    const prompt = `You are an educational AI assistant. Generate a quiz for study material.

Title: "${file.title}"
Subject: ${file.subject}
Description: ${file.description || 'Not provided'}

Generate exactly 5 multiple-choice questions to test student understanding.

IMPORTANT: Return ONLY a valid JSON array with no additional text.`;

    const quizText = await callGemini(prompt, { temperature: 0.4, maxOutputTokens: 1000 });
    const cleaned = quizText.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
    const quiz = JSON.parse(cleaned);

    return res.json({
      success: true,
      data: {
        fileId: file._id,
        title: file.title,
        subject: file.subject,
        quiz,
        totalQuestions: quiz.length,
        generatedAt: new Date()
      }
    });
  } catch (error) {
    console.error('Quiz generation error:', error.message || error);
    return res.status(500).json({ success: false, message: 'Failed to generate quiz.' });
  }
};
