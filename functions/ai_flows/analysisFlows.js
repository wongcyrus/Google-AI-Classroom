import './firebase.js';
import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { HttpsError } from 'firebase-functions/v2/https';
import { ai, vertexAI } from './ai.js';
import { z } from 'genkit';
import { AI_TEMPERATURE, AI_TOP_P, AI_MODEL, AI_TRANSCRIBE_MODEL, DEFAULT_SAFETY_SETTINGS } from './config.js';
import { sendMessageToStudent, recordIrregularity, recordVideoIrregularity, recordStudentProgress, sendMessageToTeacher, recordScreenshotAnalysis, recordActualWorkingTime, recordTaskDuration, recordLessonFeedback, recordLessonSummary, recordAudioIrregularity, recordAudioAudit, runWithToolScope } from './aiTools.js';
import { assertScopedStoragePath } from './storagePathUtils.js';
import { checkQuota } from './quotaManagement.js';
import { estimateCost, calculateCost, extractUsageTokens, assertAllowedAiModel } from './cost.js';
import { logJob } from './jobLogger.js';
import { interpolatePromptPlaceholders } from './promptInterpolation.js';
import {
  assertTeacherInClass,
  isAdminCaller,
  isTeacherInClassData,
  isStudentInClassData,
} from './authHelpers.js';

export { interpolatePromptPlaceholders };

const db = getFirestore();
const storage = getStorage();

function getDefaultBucketName() {
  try {
    return storage.bucket()?.name || '';
  } catch {
    return '';
  }
}

export async function computeVideoPromptHash(classId, resolvedUserPrompt, modelName) {
  const crypto = await import('crypto');
  const key = `${String(classId || '')}|${String(modelName || AI_MODEL)}|${String(resolvedUserPrompt || '')}`;
  return crypto.createHash('sha256').update(key).digest('hex');
}

export function getToolsForImageAnalysis() {
  return [sendMessageToStudent, recordIrregularity, recordStudentProgress, sendMessageToTeacher, recordScreenshotAnalysis];
}

export function getToolsForVideoAnalysis() {
  return [recordVideoIrregularity, recordIrregularity, recordStudentProgress, recordActualWorkingTime, recordTaskDuration, recordLessonFeedback, recordLessonSummary];
}

export function getToolsForAudioAnalysis() {
  return [recordAudioIrregularity, recordAudioAudit, sendMessageToStudent, sendMessageToTeacher];
}

/**
 * Executes AI generation with automatic exponential backoff, jitter,
 * connection reset recovery, and fallback to flash-lite if the primary model is overloaded.
 */
export async function generateWithResilience(
  generateConfig,
  preferredModel,
  fallbackModel = 'gemini-3.5-flash-lite',
  highTierFallbackModel = null
) {
  const normalizeDeprecatedModel = (m) => assertAllowedAiModel(m, AI_MODEL);
  const modelsToTry = [normalizeDeprecatedModel(preferredModel)];
  if (fallbackModel) {
    const normFallback = normalizeDeprecatedModel(fallbackModel);
    if (!modelsToTry.includes(normFallback)) {
      modelsToTry.push(normFallback);
    }
  }
  if (highTierFallbackModel) {
    const normHighTier = normalizeDeprecatedModel(highTierFallbackModel);
    if (!modelsToTry.includes(normHighTier)) {
      modelsToTry.push(normHighTier);
    }
  }

  let lastError = null;

  for (const modelName of modelsToTry) {
    const maxAttempts = 3;
    let shouldTryNextModel = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const explicitConfig = generateConfig?.config && typeof generateConfig.config === 'object' ? generateConfig.config : {};
        const baseConfig = {
          ...(generateConfig?.temperature !== undefined ? { temperature: generateConfig.temperature } : {}),
          ...(generateConfig?.topP !== undefined ? { topP: generateConfig.topP } : {}),
          ...(generateConfig?.topK !== undefined ? { topK: generateConfig.topK } : {}),
          ...explicitConfig,
        };
        const isTranscribeOrNonThinkingModel =
          typeof modelName === 'string' &&
          (modelName.includes('transcribe') || modelName.includes('-tts') || modelName.includes('-image'));
        const isGemini4 = typeof modelName === 'string' && modelName.startsWith('gemini-4');

        const configWithSafety = {
          ...baseConfig,
          safetySettings: baseConfig.safetySettings || DEFAULT_SAFETY_SETTINGS,
          // Global default: disable thinking (thinkingBudget: 0) on Gemini 2.5/3.x Flash models.
          // Transcribe/TTS/Image models do not support thinkingConfig (Vertex AI returns 400).
          // Gemini 4 uses thinkingLevel ('LOW'/'MEDIUM'/'HIGH') rather than thinkingBudget.
          ...(!isTranscribeOrNonThinkingModel && !isGemini4
            ? {
                thinkingConfig:
                  baseConfig.thinkingConfig !== undefined
                    ? baseConfig.thinkingConfig
                    : { thinkingBudget: 0 },
              }
            : {}),
        };
        let effectiveGenerateConfig = {
          ...generateConfig,
          config: configWithSafety,
        };
        if (isTranscribeOrNonThinkingModel) {
          const { thinkingConfig: _tc, thinkingBudget: _tb, ...restConfig } = configWithSafety;
          effectiveGenerateConfig = {
            ...generateConfig,
            config: restConfig,
          };
        } else if (isGemini4) {
          const {
            temperature: _t,
            topP: _p,
            top_p: _tp,
            topK: _k,
            top_k: _tk,
            thinkingConfig: _tc,
            thinkingBudget: _tb,
            ...restConfig
          } = configWithSafety;
          effectiveGenerateConfig = {
            ...generateConfig,
            config: {
              ...restConfig,
              thinkingConfig: _tc?.thinkingLevel
                ? { thinkingLevel: _tc.thinkingLevel }
                : { thinkingLevel: 'LOW' },
            },
          };
        }
        const response = await ai.generate({
          ...effectiveGenerateConfig,
          model: vertexAI.model(modelName),
        });
        return { response, modelUsed: modelName };
      } catch (err) {
        lastError = err;
        const msg = String(err?.message || err);
        const isRetryable =
          msg.includes('overloaded') ||
          msg.includes('connection reset') ||
          msg.includes('ECONNRESET') ||
          msg.includes('ETIMEDOUT') ||
          msg.includes('fetch failed') ||
          msg.includes('socket') ||
          msg.includes('timeout') ||
          msg.includes('Timeout') ||
          msg.includes('503') ||
          msg.includes('429') ||
          msg.includes('504') ||
          msg.includes('SyntaxError') ||
          msg.includes('JSON5') ||
          msg.includes('RESOURCE_EXHAUSTED') ||
          msg.includes('UNAVAILABLE') ||
          msg.includes('INTERNAL');

        console.warn(`[AI Resilience] Attempt ${attempt}/${maxAttempts} for model ${modelName} encountered: ${msg}`);

        if (!isRetryable) {
          throw err;
        }

        shouldTryNextModel = true;
        if (attempt < maxAttempts) {
          const backoffMs = Math.min(800 * Math.pow(2, attempt - 1) + Math.random() * 400, 4000);
          await new Promise((res) => setTimeout(res, backoffMs));
        }
      }
    }
    if (!shouldTryNextModel) {
      break;
    }
  }

  throw lastError;
}

export const analyzeImageFlow = ai.defineFlow(
  {
    name: 'analyzeImageFlow',
    inputSchema: z.object({
      screenshots: z.record(z.object({ url: z.string(), email: z.string() })),
      prompt: z.string(),
      classId: z.string(),
      model: z.string().optional(),
    }),
    outputSchema: z.record(z.string()),
  },
  async ({ screenshots, prompt, classId, model }, sideChannel) => {
    const callerAuth = sideChannel?.context?.auth ?? sideChannel?.auth ?? null;
    if (!callerAuth) {
      throw new HttpsError('unauthenticated', 'Authentication context is required for image analysis.');
    }
    await assertTeacherInClass(callerAuth, classId, db);
    const activeModel = assertAllowedAiModel(model, AI_MODEL);
    const bucketName = getDefaultBucketName();
    const analysisResults = {};
    for (const [studentUid, { url, email }] of Object.entries(screenshots)) {
      const normalizedPath = assertScopedStoragePath(
        url,
        [`screenshots/${classId}/`, `irregularities/${classId}/`, `temp_ai/${classId}/`],
        { bucketName }
      );
      const safeMediaUrl = bucketName ? `gs://${bucketName}/${normalizedPath}` : normalizedPath;
      const resolvedUserPrompt = interpolatePromptPlaceholders(prompt, {
        classId,
        studentEmail: email,
        studentUid,
        studentName: email,
      });
      const fullPrompt = [
        { text: `This screen belongs to ${email} (image URL: ${safeMediaUrl}). The class ID is ${classId}. The student UID is ${studentUid}. Analyze the screen to identify the current task (e.g., 'Question 5', 'Writing introduction'). Call the 'recordScreenshotAnalysis' tool with the identified task. Also, perform the original analysis based on the user's prompt: ${resolvedUserPrompt}` },
        { media: { url: safeMediaUrl } },
      ];
      const media = [{ media: { url: safeMediaUrl } }];

      const estimatedCost = estimateCost(fullPrompt.find(p => p.text)?.text, media, activeModel);
      const hasQuota = await checkQuota(classId, estimatedCost);

      if (!hasQuota) {
        await logJob({
          classId,
          studentUid,
          studentEmail: email,
          jobType: 'analyzeImage',
          status: 'blocked-by-quota',
          promptText: fullPrompt.find(p => p.text)?.text,
          mediaPaths: media.map(m => m.media.url),
          cost: 0,
          modelUsed: activeModel,
        });
        analysisResults[studentUid] = 'Error: Insufficient quota.';
        continue;
      }

      try {
        const { response, modelUsed: actualModel } = await runWithToolScope(
          { classId, studentUid, studentEmail: email },
          () =>
            generateWithResilience({
              temperature: AI_TEMPERATURE,
              topP: AI_TOP_P,
              prompt: fullPrompt,
              tools: getToolsForImageAnalysis(),
              maxToolRoundtrips: 10,
            }, activeModel)
        );
        console.log(`AI response usage (${actualModel}):`, response.usage);
        const usage = extractUsageTokens(response);
        const cost = calculateCost(usage, actualModel);

        await logJob({
          classId,
          studentUid,
          studentEmail: email,
          jobType: 'analyzeImage',
          status: 'completed',
          promptText: fullPrompt.find(p => p.text)?.text,
          mediaPaths: media.map(m => m.media.url),
          usage,
          cost,
          modelUsed: actualModel,
          result: response.text,
        });
        analysisResults[studentUid] = response.text;
      } catch (error) {
        await logJob({
          classId,
          studentUid,
          studentEmail: email,
          jobType: 'analyzeImage',
          status: 'failed',
          promptText: fullPrompt.find(p => p.text)?.text,
          mediaPaths: media.map(m => m.media.url),
          cost: 0,
          modelUsed: activeModel,
          errorDetails: error.message,
        });
        analysisResults[studentUid] = `Error: ${error.message}`;
      }
    }
    return analysisResults;
  }
);

export const analyzeSingleVideoFlow = ai.defineFlow(
  {
    name: 'analyzeSingleVideoFlow',
    inputSchema: z.object({
      videoUrl: z.string(),
      prompt: z.string(),
      classId: z.string(),
      studentUid: z.string(),
      studentEmail: z.string(),
      masterJobId: z.string().optional(),
      startTime: z.string({ description: "The start time of the class in ISO 8601 format." }),
      endTime: z.string({ description: "The end time of the class in ISO 8601 format." }),
      model: z.string().optional(),
      frameRate: z.number().optional(),
    }),
    outputSchema: z.object({
      result: z.string(),
      jobId: z.string(),
    }),
  },
  async ({ videoUrl, prompt, classId, studentUid, studentEmail, masterJobId, startTime, endTime, model, frameRate }) => {
    const activeModel = assertAllowedAiModel(model, AI_MODEL);
    const bucketName = getDefaultBucketName();
    const scopedVideoPath = assertScopedStoragePath(
      videoUrl,
      [`videos/${classId}/`, `classes/${classId}/tasks/`],
      { bucketName }
    );
    const safeVideoUri = bucketName ? `gs://${bucketName}/${scopedVideoPath}` : scopedVideoPath;
    const startDate = new Date(startTime);
    const endDate = new Date(endTime);

    let captureInterval = typeof frameRate === 'number' && frameRate > 0 ? frameRate : null;
    if (!captureInterval) {
      try {
        const classDoc = await db.collection('classes').doc(classId).get();
        if (classDoc && typeof classDoc.data === 'function') {
          const cData = classDoc.data();
          if (cData?.frameRate) {
            captureInterval = Number(cData.frameRate);
          }
        }
      } catch (cErr) {
        console.warn(`[analyzeSingleVideoFlow] Could not fetch class frameRate for ${classId}:`, cErr.message);
      }
    }
    if (!captureInterval || isNaN(captureInterval)) {
      captureInterval = 15;
    }
    const intervalMinutes = (captureInterval / 60).toFixed(2).replace(/\.?0+$/, '');

    const resolvedUserPrompt = interpolatePromptPlaceholders(prompt, {
      captureInterval,
      frameRate: captureInterval,
      classId,
      studentEmail,
      studentUid,
      startTime: startDate.toISOString(),
      endTime: endDate.toISOString(),
    });

    const promptText = `You are analyzing a video for a student.\nStudent Email: ${studentEmail}\nStudent UID: ${studentUid}\nClass ID: ${classId}\nLesson Start Time: ${startDate.toISOString()}\nLesson End Time: ${endDate.toISOString()}\n\nNote: The video is a condensed time-lapse screencast compiled at 1 frame per second from screenshots captured roughly every ${captureInterval} seconds (1 second of video represents ~${captureInterval} seconds or ~${intervalMinutes} minutes of real student activity). The video duration represents the student's actual active time in class. Do not record working time greater than the actual screen sharing duration captured in this video.\n\nPlease analyze the video based on the user's prompt: "${resolvedUserPrompt}"\n\nWhen you need to record information about the lesson, use the provided 'Lesson Start Time' and 'Lesson End Time' for the 'startTime' and 'endTime' parameters of the tools.\nIf you mention specific moments in the video, please provide timestamps in the format HH:MM:SS.`;

    const promptHash = await computeVideoPromptHash(classId, resolvedUserPrompt, activeModel);

    const fullPrompt = [
      { media: { url: safeVideoUri, contentType: 'video/mp4' } },
      { text: promptText },
    ];
    const media = [{ media: { url: safeVideoUri, contentType: 'video/mp4' } }];

    const estimatedCost = estimateCost(fullPrompt.find(p => p.text)?.text, media, activeModel);
    const hasQuota = await checkQuota(classId, estimatedCost);

    if (!hasQuota) {
      const jobId = await logJob({
        classId,
        studentUid,
        studentEmail,
        jobType: 'analyzeSingleVideo',
        status: 'blocked-by-quota',
        promptText: fullPrompt.find(p => p.text)?.text,
        promptHash,
        mediaPaths: media.map(m => m.media.url),
        cost: 0,
        modelUsed: activeModel,
        masterJobId,
      });
      return { result: 'Error: Insufficient quota.', jobId };
    }

    try {
      const tools = getToolsForVideoAnalysis();

      const { response, modelUsed: actualModel } = await runWithToolScope(
        { classId, studentUid, studentEmail },
        () =>
          generateWithResilience({
            temperature: AI_TEMPERATURE,
            topP: AI_TOP_P,
            prompt: fullPrompt,
            tools: tools,
            maxToolRoundtrips: 10,
          }, activeModel)
      );
      console.log(`AI video response usage (${actualModel}):`, response.usage);
      const usage = extractUsageTokens(response);
      const cost = calculateCost(usage, actualModel);

      const jobId = await logJob({
        classId,
        studentUid,
        studentEmail,
        jobType: 'analyzeSingleVideo',
        status: 'completed',
        promptText: fullPrompt.find(p => p.text)?.text,
        promptHash,
        mediaPaths: media.map(m => m.media.url),
        usage,
        cost,
        modelUsed: actualModel,
        result: response.text,
        masterJobId,
      });
      return { result: response.text, jobId };
    } catch (error) {
      const jobId = await logJob({
        classId,
        studentUid,
        studentEmail,
        jobType: 'analyzeSingleVideo',
        status: 'failed',
        promptText: fullPrompt.find(p => p.text)?.text,
        promptHash,
        mediaPaths: media.map(m => m.media.url),
        cost: 0,
        modelUsed: activeModel,
        errorDetails: error.message,
        masterJobId,
      });
      return { result: `Error: ${error.message}`, jobId };
    }
  }
);

export const analyzeAllImagesFlow = ai.defineFlow(
  {
    name: 'analyzeAllImagesFlow',
    inputSchema: z.object({
      screenshots: z.record(z.object({ url: z.string(), email: z.string() })),
      prompt: z.string(),
      classId: z.string(),
      model: z.string().optional(),
    }),
    outputSchema: z.string(),
  },
  async ({ screenshots, prompt, classId, model }, sideChannel) => {
    const callerAuth = sideChannel?.context?.auth ?? sideChannel?.auth ?? null;
    if (!callerAuth) {
      throw new HttpsError('unauthenticated', 'Authentication context is required for batch image analysis.');
    }
    await assertTeacherInClass(callerAuth, classId, db);
    const activeModel = assertAllowedAiModel(model, AI_MODEL);
    const bucketName = getDefaultBucketName();
    const safeScreenshots = {};
    const studentEmailsByUid = {};
    for (const [uid, entry] of Object.entries(screenshots)) {
      const normalizedPath = assertScopedStoragePath(
        entry.url,
        [`screenshots/${classId}/`, `irregularities/${classId}/`, `temp_ai/${classId}/`],
        { bucketName }
      );
      safeScreenshots[uid] = {
        email: entry.email,
        url: bucketName ? `gs://${bucketName}/${normalizedPath}` : normalizedPath,
      };
      studentEmailsByUid[uid] = entry.email;
    }
    const imageParts = Object.entries(safeScreenshots).flatMap(([studentUid, { url, email }]) => (
      [
        { text: `The following image is the screen shot from ${email} (student UID: ${studentUid}, image URL: ${url}):` },
        { media: { url } },
      ]
    ));

    const fullPrompt = [
      ...imageParts,
      { text: `The class ID is ${classId}. ${prompt}` },
    ];

    const media = Object.values(safeScreenshots).map(s => ({ media: { url: s.url } }));

    const estimatedCost = estimateCost(fullPrompt.find(p => p.text)?.text, media, activeModel);
    const hasQuota = await checkQuota(classId, estimatedCost);

    if (!hasQuota) {
      await logJob({
        classId,
        jobType: 'analyzeAllImages',
        status: 'blocked-by-quota',
        promptText: fullPrompt.find(p => p.text)?.text,
        mediaPaths: media.map(m => m.media.url),
        cost: 0,
        modelUsed: activeModel,
      });
      return 'Error: Insufficient quota.';
    }

    try {
      const numScreenshots = Object.keys(safeScreenshots).length;
      const maxToolRoundtrips = Math.max(5, numScreenshots * 3);

      const { response, modelUsed: actualModel } = await runWithToolScope(
        { classId, allowedStudentUids: Object.keys(safeScreenshots), studentEmailsByUid },
        () =>
          generateWithResilience({
            temperature: AI_TEMPERATURE,
            topP: AI_TOP_P,
            prompt: fullPrompt,
            tools: getToolsForImageAnalysis(),
            maxToolRoundtrips,
          }, activeModel)
      );
      console.log(`AI all-images response usage (${actualModel}):`, response.usage);
      const usage = extractUsageTokens(response);
      const cost = calculateCost(usage, actualModel);

      await logJob({
        classId,
        jobType: 'analyzeAllImages',
        status: 'completed',
        promptText: fullPrompt.find(p => p.text)?.text,
        mediaPaths: media.map(m => m.media.url),
        usage,
        cost,
        modelUsed: actualModel,
        result: response.text,
      });

      return response.text;
    } catch (error) {
      await logJob({
        classId,
        jobType: 'analyzeAllImages',
        status: 'failed',
        promptText: fullPrompt.find(p => p.text)?.text,
        mediaPaths: media.map(m => m.media.url),
        cost: 0,
        modelUsed: activeModel,
        errorDetails: error.message,
      });
      return `Error: ${error.message}`;
    }
  }
);

export const analyzeFaceFallbackFlow = ai.defineFlow(
  {
    name: 'analyzeFaceFallbackFlow',
    inputSchema: z.object({
      classId: z.string(),
      studentUid: z.string(),
      studentEmail: z.string(),
      webcamUrl: z.string(),
      screenUrl: z.string().optional(),
      model: z.string().optional(),
    }),
    outputSchema: z.object({
      faceStatus: z.string(),
      confidence: z.number().optional(),
      reason: z.string().optional(),
      cost: z.number().optional(),
      error: z.string().optional(),
    }),
  },
  async ({ classId, studentUid, studentEmail, webcamUrl, screenUrl, model }, sideChannel) => {
    const callerAuth = sideChannel?.context?.auth ?? sideChannel?.auth ?? null;
    if (!callerAuth) {
      throw new HttpsError('unauthenticated', 'Authentication context is required for face fallback analysis.');
    }
    const classDoc = await db.collection('classes').doc(classId).get();
    if (!classDoc.exists) {
      throw new HttpsError('permission-denied', 'Caller is not authorized for face fallback in this class.');
    }
    const classData = classDoc.data() || {};
    const bucketName = getDefaultBucketName();
    let isTeacherOrAdmin = isAdminCaller(callerAuth);
    let safeWebcamUrl;
    if (!isTeacherOrAdmin) {
      const authorizedTeacher = isTeacherInClassData(classData, callerAuth);
      const authorizedSelfStudent = isStudentInClassData(classData, callerAuth) && studentUid === callerAuth.uid;
      if (!authorizedTeacher && !authorizedSelfStudent) {
        throw new HttpsError('permission-denied', 'Caller is not authorized for face fallback in this class.');
      }
      isTeacherOrAdmin = authorizedTeacher;
      const allowedImagePrefixes = authorizedTeacher
        ? [`screenshots/${classId}/`, `irregularities/${classId}/`, `temp_ai/${classId}/`, 'temp_ai/fallback_']
        : [`temp_ai/${classId}/fallback_${callerAuth.uid}_`, `temp_ai/fallback_${callerAuth.uid}_`, `screenshots/${classId}/${callerAuth.uid}/`, `irregularities/${classId}/${callerAuth.uid}/`];
      const normWebcam = assertScopedStoragePath(webcamUrl, allowedImagePrefixes, { bucketName });
      safeWebcamUrl = bucketName ? `gs://${bucketName}/${normWebcam}` : normWebcam;
      if (screenUrl) {
        assertScopedStoragePath(screenUrl, allowedImagePrefixes, { bucketName });
      }
    } else {
      const normWebcam = assertScopedStoragePath(
        webcamUrl,
        [`screenshots/${classId}/`, `irregularities/${classId}/`, `temp_ai/${classId}/`, 'temp_ai/fallback_'],
        { bucketName }
      );
      safeWebcamUrl = bucketName ? `gs://${bucketName}/${normWebcam}` : normWebcam;
    }
    if (!classData.enableCloudFallback) {
      return {
        faceStatus: 'disabled',
        reason: 'Cloud Fallback is disabled by the teacher for this class.',
      };
    }

    const effectiveStudentEmail = isTeacherOrAdmin
      ? (studentEmail || '')
      : (callerAuth.token?.email || '');
    const activeModel = assertAllowedAiModel((isTeacherOrAdmin && model) ? model : (classData.aiModel || AI_MODEL), AI_MODEL);
    const media = [{ media: { url: safeWebcamUrl } }];
    let promptText = classData.liveImagePrompt?.promptText;
    if (promptText) {
      promptText = promptText
        .replace(/\{\{studentEmail\}\}/g, effectiveStudentEmail)
        .replace(/\{\{studentUid\}\}/g, studentUid || '')
        .replace(/\{\{classId\}\}/g, classId || '');
    } else {
      promptText = `Analyze this classroom invigilation webcam photo of student ${effectiveStudentEmail} (UID: ${studentUid}, class: ${classId}).
Determine the student's face presence and gaze orientation.
Rules:
1. Is there a human face present? If no face is visible, status is 'no_face'.
2. Are multiple faces present? If more than 1 person is in frame, status is 'multiple_faces'.
3. Is the student looking forward/centered at their computer screen? If their head or gaze is turned significantly away (left, right, looking at another device, looking away from exam), status is 'looking_away'.
4. If the student is sitting normally facing their screen/work, status is 'normal'.

Respond ONLY with valid JSON in this exact structure:
{
  "faceStatus": "normal" | "looking_away" | "no_face" | "multiple_faces",
  "confidence": 0.95,
  "reason": "Brief explanation"
}`;
    }

    const fullPrompt = [
      { text: promptText },
      { media: { url: safeWebcamUrl } }
    ];

    const estimatedCost = estimateCost(promptText, media, activeModel);
    const hasQuota = await checkQuota(classId, estimatedCost);

    if (!hasQuota) {
      await logJob({
        classId,
        studentUid,
        studentEmail: effectiveStudentEmail,
        jobType: 'cloudFallbackFaceAnalysis',
        status: 'blocked-by-quota',
        promptText,
        mediaPaths: [safeWebcamUrl],
        cost: 0,
        modelUsed: activeModel,
      });
      return { faceStatus: 'quota_exceeded', error: 'Insufficient AI Quota.' };
    }

    try {
      const { response, modelUsed: actualModel } = await generateWithResilience({
        temperature: 0.1,
        topP: 0.9,
        prompt: fullPrompt,
      }, activeModel);

      const usage = extractUsageTokens(response);
      const cost = calculateCost(usage, actualModel);

      let parsed;
      try {
        const text = response.text.trim().replace(/^```json\s*/i, '').replace(/\s*```$/i, '');
        parsed = JSON.parse(text);
      } catch (parseErr) {
        console.warn("Could not parse JSON response from Gemini, text:", response.text);
        if (response.text.toLowerCase().includes('looking_away') || response.text.toLowerCase().includes('looking away')) {
          parsed = { faceStatus: 'looking_away', confidence: 0.8, reason: response.text };
        } else if (response.text.toLowerCase().includes('no_face') || response.text.toLowerCase().includes('no face')) {
          parsed = { faceStatus: 'no_face', confidence: 0.8, reason: response.text };
        } else if (response.text.toLowerCase().includes('multiple')) {
          parsed = { faceStatus: 'multiple_faces', confidence: 0.8, reason: response.text };
        } else {
          parsed = { faceStatus: 'analysis_error', confidence: 0, reason: `Invalid response format from AI: ${response.text}` };
        }
      }

      const VALID_FACE_STATUSES = new Set(['normal', 'looking_away', 'no_face', 'multiple_faces', 'analysis_error']);
      const normalizedFaceStatus = VALID_FACE_STATUSES.has(parsed?.faceStatus) ? parsed.faceStatus : 'analysis_error';

      await logJob({
        classId,
        studentUid,
        studentEmail: effectiveStudentEmail,
        jobType: 'cloudFallbackFaceAnalysis',
        status: 'completed',
        promptText,
        mediaPaths: [safeWebcamUrl],
        usage,
        cost,
        modelUsed: actualModel,
        result: JSON.stringify({ ...parsed, faceStatus: normalizedFaceStatus }),
      });

      return {
        faceStatus: normalizedFaceStatus,
        confidence: normalizedFaceStatus === 'analysis_error' ? 0 : (parsed.confidence ?? 0.5),
        reason: parsed.reason || '',
        cost,
      };
    } catch (error) {
      await logJob({
        classId,
        studentUid,
        studentEmail: effectiveStudentEmail,
        jobType: 'cloudFallbackFaceAnalysis',
        status: 'failed',
        promptText,
        mediaPaths: [safeWebcamUrl],
        cost: 0,
        modelUsed: activeModel,
        errorDetails: error.message,
      });
      return { faceStatus: 'error', error: error.message };
    }
  }
);

export const analyzeAudioFlow = ai.defineFlow(
  {
    name: 'analyzeAudioFlow',
    inputSchema: z.object({
      audioUrl: z.string().nullish().describe('URL or storage path of the audio recording'),
      transcript: z.string().nullish().describe('Existing browser or on-device STT transcript to analyze without retranscribing audio'),
      classId: z.string(),
      studentUid: z.string(),
      studentEmail: z.string().nullish(),
      prompt: z.string().nullish(),
      model: z.string().nullish(),
      diarization: z.boolean().nullish().default(true),
    }).refine(
      ({ audioUrl, transcript }) => Boolean(audioUrl?.trim() || transcript?.trim()),
      { message: 'Either audioUrl or transcript is required' }
    ),
    outputSchema: z.object({
      transcript: z.string().optional(),
      summary: z.string().optional(),
      cost: z.number().optional(),
      error: z.string().optional(),
    }),
  },
  async ({ audioUrl = '', transcript = '', classId, studentUid, studentEmail = '', prompt = '', model, diarization = true }, sideChannel) => {
    const callerAuth = sideChannel?.context?.auth ?? sideChannel?.auth ?? null;
    if (!callerAuth) {
      throw new HttpsError('unauthenticated', 'Authentication context is required for audio analysis.');
    }
    const bucketName = getDefaultBucketName();
    let classData = null;
    let isTeacherOrAdmin = isAdminCaller(callerAuth);
    let safeAudioUrl = '';
    if (!isTeacherOrAdmin) {
      const classSnap = await db.collection('classes').doc(classId).get();
      classData = classSnap?.exists ? (classSnap.data() || {}) : null;
      const authorizedTeacher = classData && isTeacherInClassData(classData, callerAuth);
      const authorizedSelfStudent = classData && isStudentInClassData(classData, callerAuth) && studentUid === callerAuth.uid;
      if (!authorizedTeacher && !authorizedSelfStudent) {
        throw new HttpsError('permission-denied', 'Caller is not authorized to analyze audio for this student in this class.');
      }
      isTeacherOrAdmin = Boolean(authorizedTeacher);
      if (!isTeacherOrAdmin && !classData?.enableAudioCapture && !classData?.enableAudioInvigilation) {
        throw new HttpsError('failed-precondition', 'Audio analysis is not enabled for this class.');
      }
      if (audioUrl && audioUrl.trim()) {
        const allowedAudioPrefixes = authorizedTeacher
          ? [`audio/${classId}/`, `recordings/${classId}/`, `irregularities/${classId}/`, `projectMeetings/${classId}/`]
          : [`audio/${classId}/${callerAuth.uid}/`, `irregularities/${classId}/${callerAuth.uid}/`];
        const normAudio = assertScopedStoragePath(audioUrl, allowedAudioPrefixes, { bucketName });
        safeAudioUrl = bucketName ? `gs://${bucketName}/${normAudio}` : normAudio;
      }
    } else if (audioUrl && audioUrl.trim()) {
      const normAudio = assertScopedStoragePath(
        audioUrl,
        [`audio/${classId}/`, `recordings/${classId}/`, `irregularities/${classId}/`, `projectMeetings/${classId}/`],
        { bucketName }
      );
      safeAudioUrl = bucketName ? `gs://${bucketName}/${normAudio}` : normAudio;
    }
    // Students cannot override model, system prompt, or send unbounded transcript payloads
    const effectivePrompt = isTeacherOrAdmin
      ? prompt
      : (classData?.liveAudioPrompt?.promptText || classData?.sessionAudioPrompt?.promptText || '');
    const transcribeModel = assertAllowedAiModel((isTeacherOrAdmin && model) ? model : (AI_TRANSCRIBE_MODEL || 'gemini-3.5-transcribe'), AI_TRANSCRIBE_MODEL);
    const reasoningModel = assertAllowedAiModel(AI_MODEL || 'gemini-3.5-flash-lite', AI_MODEL);
    const rawSuppliedTranscript = (transcript || '').trim();
    if (!isTeacherOrAdmin && rawSuppliedTranscript.length > 8000) {
      throw new HttpsError('invalid-argument', 'Transcript exceeds maximum permitted length (8000 characters).');
    }
    const suppliedTranscript = rawSuppliedTranscript;
    const effectiveStudentEmail = isTeacherOrAdmin
      ? (studentEmail || '')
      : (callerAuth.token?.email || '');

    const transcribePrompt = `Transcribe this student audio recording verbatim in its original spoken language (Cantonese, Mandarin, or English) with speaker diarization timestamps (e.g., [00:05] Speaker 1: ...). If there is background silence or no intelligible speech, output [NO_SPEECH_DETECTED].`;

    const estimatedCost = suppliedTranscript
      ? estimateCost(`${effectivePrompt}\n${suppliedTranscript}`, [], reasoningModel) + 0.0001
      : estimateCost(transcribePrompt, [{ media: { url: safeAudioUrl } }], transcribeModel) + 0.0001;
    const hasQuota = await checkQuota(classId, estimatedCost);

    if (!hasQuota) {
      await logJob({
        classId,
        studentUid,
        studentEmail: effectiveStudentEmail,
        jobType: 'analyzeAudio',
        status: 'blocked-by-quota',
        promptText: suppliedTranscript ? prompt : transcribePrompt,
        mediaPaths: safeAudioUrl ? [safeAudioUrl] : [],
        cost: 0,
        modelUsed: suppliedTranscript ? reasoningModel : transcribeModel,
      });
      return { error: 'Insufficient quota.' };
    }

    try {
      // -------------------------------------------------------------
      // Step 1: Specialized Audio Transcription (NO tools passed to STT model)
      // -------------------------------------------------------------
      let rawTranscript = suppliedTranscript;
      let transcribeUsage = {};
      let actualTranscribeModel = null;
      if (!rawTranscript) {
        const transcription = await generateWithResilience({
          temperature: 0.1,
          prompt: [
            { text: transcribePrompt },
            { media: { url: safeAudioUrl } },
          ],
        }, transcribeModel);
        const transcribeResponse = transcription.response;
        actualTranscribeModel = transcription.modelUsed;
        rawTranscript = (transcribeResponse.text || '').trim();
        if (!rawTranscript && transcribeResponse.message?.content) {
          rawTranscript = transcribeResponse.message.content
            .map((p) => {
              if (p.text) return p.text;
              if (p.audioTranscription?.words) {
                return p.audioTranscription.words.map((w) => w.word).join(' ');
              }
              return '';
            })
            .filter(Boolean)
            .join(' ')
            .trim();
        }
        transcribeUsage = extractUsageTokens(transcribeResponse);
      }
      let totalCost = actualTranscribeModel
        ? calculateCost(transcribeUsage, actualTranscribeModel)
        : 0;
      let auditSummary = '';
      let actualReasoningModel = null;
      let reasoningUsage = { inputTokens: 0, outputTokens: 0, thoughtsTokens: 0, totalTokens: 0 };

      // -------------------------------------------------------------
      // Step 2: Reasoning & Irregularity Tool Execution (WITH tools on Flash-Lite)
      // -------------------------------------------------------------
      const hasSpeech = rawTranscript && !rawTranscript.includes('[NO_SPEECH_DETECTED]');
      if (hasSpeech) {
        const customPromptText = typeof effectivePrompt === 'string' ? effectivePrompt.trim() : (effectivePrompt?.promptText || '');
        let reasoningPrompt = '';
        if (customPromptText) {
          if (customPromptText.includes('{{transcript}}')) {
            reasoningPrompt = customPromptText
              .replace(/\{\{transcript\}\}/g, rawTranscript)
              .replace(/\{\{classId\}\}/g, classId)
              .replace(/\{\{studentUid\}\}/g, studentUid)
              .replace(/\{\{studentEmail\}\}/g, effectiveStudentEmail);
          } else {
            reasoningPrompt = `${customPromptText}

Class ID: ${classId}. Student UID: ${studentUid}. Student Email: ${effectiveStudentEmail}.
Audio Source: ${safeAudioUrl}.

Audio Transcript:
"""
${rawTranscript}
"""`;
          }
        } else {
          reasoningPrompt = `You are an AI Classroom Invigilator analyzing a student audio recording transcript during an exam.
Class ID: ${classId}. Student UID: ${studentUid}. Student Email: ${effectiveStudentEmail}.
Audio Source: ${safeAudioUrl}.

Audio Transcript:
"""
${rawTranscript}
"""

Instructions:
1. Carefully analyze the transcript for unauthorized talking, student collusion, reading exam questions aloud, or whispering answers.
2. If suspicious multi-speaker discussion, unauthorized talking, or exam answer recitation is detected, call the 'recordAudioIrregularity' tool with title, message, risk level ('low', 'medium', 'high'), and timestamp offsets.
3. Call the 'recordAudioAudit' tool with the complete transcript, speakerCount, summary, and verdict ('clean_exam', 'suspicious_collaboration', 'whisper_detected', 'background_noise', 'inconclusive').`;
        }

        const scopedStudentUid = isTeacherOrAdmin ? studentUid : (callerAuth?.uid || studentUid);
        const scopedStudentEmail = effectiveStudentEmail;
        const { response: reasoningResponse, modelUsed: usedReasoningModel } = await runWithToolScope(
          {
            classId,
            studentUid: scopedStudentUid,
            studentEmail: scopedStudentEmail,
            allowAudioAuditWrite: isTeacherOrAdmin,
          },
          () =>
            generateWithResilience({
              temperature: AI_TEMPERATURE,
              topP: AI_TOP_P,
              prompt: reasoningPrompt,
              tools: getToolsForAudioAnalysis(),
              maxToolRoundtrips: 5,
            }, reasoningModel)
        );

        actualReasoningModel = usedReasoningModel;
        auditSummary = reasoningResponse.text || '';
        reasoningUsage = extractUsageTokens(reasoningResponse);
        totalCost += calculateCost(reasoningUsage, actualReasoningModel);
      }

      const combinedInputTokens = (transcribeUsage.inputTokens || 0) + (reasoningUsage.inputTokens || 0);
      const combinedOutputTokens = (transcribeUsage.outputTokens || 0) + (reasoningUsage.outputTokens || 0);
      const combinedThoughtsTokens = (transcribeUsage.thoughtsTokens || 0) + (reasoningUsage.thoughtsTokens || 0);

      await logJob({
        classId,
        studentUid,
        studentEmail: effectiveStudentEmail,
        jobType: 'analyzeAudio',
        status: 'completed',
        promptText: transcribePrompt,
        mediaPaths: safeAudioUrl ? [safeAudioUrl] : [],
        usage: {
          inputTokens: combinedInputTokens,
          outputTokens: combinedOutputTokens,
          thoughtsTokens: combinedThoughtsTokens,
          totalTokens: combinedInputTokens + combinedOutputTokens + combinedThoughtsTokens,
        },
        cost: totalCost,
        modelUsed: actualTranscribeModel && actualReasoningModel
          ? `${actualTranscribeModel} + ${actualReasoningModel}`
          : actualReasoningModel || actualTranscribeModel || reasoningModel,
        result: rawTranscript,
      });

      return {
        transcript: rawTranscript,
        summary: auditSummary,
        cost: totalCost,
      };
    } catch (error) {
      console.error('Error in analyzeAudioFlow:', error);
      await logJob({
        classId,
        studentUid,
        studentEmail: effectiveStudentEmail,
        jobType: 'analyzeAudio',
        status: 'failed',
        promptText: suppliedTranscript ? prompt : transcribePrompt,
        mediaPaths: safeAudioUrl ? [safeAudioUrl] : [],
        cost: 0,
        modelUsed: suppliedTranscript ? reasoningModel : transcribeModel,
        errorDetails: error.message,
      });
      return { error: error.message };
    }
  }
);