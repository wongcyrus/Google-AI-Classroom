/**
 * Standardized Cross-Browser File Export Utility
 * Supports Native Microsoft Excel (.xlsx) OpenXML generation,
 * RFC 4180 CSV serialization, JSON formatting, and plain-text file downloads.
 */

import writeXlsxFile from 'write-excel-file/universal';
import readXlsxFile from 'read-excel-file/universal';

/**
 * Escapes a single field value for RFC 4180 CSV compliance.
 * - Wraps fields in quotes if they contain commas, newlines, or quotes.
 * - Doubles internal double quotes.
 * 
 * @param {*} val - Value to escape
 * @returns {string} Escaped string
 */
export function escapeCsvField(val) {
  if (val === null || val === undefined) return '""';
  if (val instanceof Date) return `"${val.toISOString()}"`;
  let str = typeof val === 'object' ? JSON.stringify(val) : String(val);
  // Neutralize spreadsheet CSV/Excel formula injection (=, +, -, @, tab, CR)
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

/**
 * Generates an RFC 4180 compliant CSV string with UTF-8 BOM.
 * Filters empty header columns and pads rows to ensure column alignment.
 * 
 * @param {Array<string>} headers - Header column names
 * @param {Array<Array<*>>} rows - 2D array of rows
 * @returns {string} Complete CSV string with BOM
 */
export function generateCsvContent(headers, rows) {
  // Filter out empty or whitespace-only header columns and track valid indices
  const validIndices = [];
  const cleanHeaders = [];
  (headers || []).forEach((h, idx) => {
    const name = String(h ?? '').trim();
    if (name) {
      validIndices.push(idx);
      cleanHeaders.push(name);
    }
  });

  const headerLine = cleanHeaders.map(h => escapeCsvField(h)).join(",");
  const rowLines = (rows || []).map(row => {
    const rowCells = validIndices.map(idx => (row && row[idx] !== undefined && row[idx] !== null ? row[idx] : ''));
    return rowCells.map(cell => escapeCsvField(cell)).join(",");
  });
  return "\uFEFF" + [headerLine, ...rowLines].join("\r\n");
}

/**
 * Triggers a browser download of text/blob data.
 * 
 * @param {string|Blob} content - File content or Blob
 * @param {string} filename - Filename with extension
 * @param {string} mimeType - MIME type
 */
export function downloadFile(content, filename, mimeType = "text/plain;charset=utf-8;") {
  const blob = content instanceof Blob ? content : new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.setAttribute("href", url);
  link.setAttribute("download", filename);
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

/**
 * Downloads a Blob directly with safe link removal.
 * 
 * @param {Blob} blob 
 * @param {string} filename 
 */
export function downloadBlob(blob, filename) {
  downloadFile(blob, filename, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
}

/**
 * Standardized Cross-Browser Microsoft Excel (.xlsx) Export Utility.
 * Generates genuine OpenXML workbooks with bold headers, preserving UTF-8 Unicode
 * for Chinese characters, numbers, and booleans without code page errors.
 * 
 * @param {Array<string>} headers - Column names
 * @param {Array<Array<*>>} rows - Row data
 * @param {string} filename - Output filename (defaults to data_export.xlsx)
 * @returns {Promise<Blob>} Generated Excel Blob
 */
export async function exportToExcel(headers = [], rows = [], filename = "data_export.xlsx") {
  const cleanFilename = filename.toLowerCase().endsWith('.xlsx')
    ? filename
    : `${filename.replace(/\.csv$/i, '')}.xlsx`;

  // Format headers with bold styling
  const headerCells = headers.map(h => ({
    value: String(h ?? ''),
    fontWeight: 'bold',
  }));

  // Format data cells with native type mapping
  const dataCells = rows.map(row =>
    (row || []).map(cell => {
      if (cell === null || cell === undefined) {
        return { type: String, value: '' };
      }
      if (typeof cell === 'number') {
        return { type: Number, value: cell };
      }
      if (typeof cell === 'boolean') {
        return { type: Boolean, value: cell };
      }
      return { type: String, value: String(cell) };
    })
  );

  const fileData = [headerCells, ...dataCells];
  const result = await writeXlsxFile(fileData, { buffer: true });
  const blob = typeof result?.toBlob === 'function' ? await result.toBlob() : result;

  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    downloadBlob(blob, cleanFilename);
  }

  return blob;
}

/**
 * Reads an Excel (.xlsx / .xls) file or ArrayBuffer into a 2D array of rows.
 * 
 * @param {File|Blob|ArrayBuffer} fileOrBuffer 
 * @returns {Promise<Array<Array<*>>>} 2D array of cell values
 */
export async function readExcelFile(fileOrBuffer) {
  if (!fileOrBuffer) return [];
  let buffer = fileOrBuffer;
  if (typeof fileOrBuffer.arrayBuffer === 'function') {
    buffer = await fileOrBuffer.arrayBuffer();
  }
  const result = await readXlsxFile(buffer);
  if (!result || result.length === 0) return [];

  // If result is an array of sheet objects [{ sheet: 'Sheet1', data: [...] }]
  if (result[0] && Array.isArray(result[0].data)) {
    return result[0].data;
  }
  return result;
}



/**
 * Exports an object or array as formatted JSON.
 * 
 * @param {object|Array} data - JavaScript object to export
 * @param {string} filename - Output filename (defaults to export.json)
 */
export function exportToJson(data, filename = "export.json") {
  const jsonContent = JSON.stringify(data, null, 2);
  downloadFile(jsonContent, filename, "application/json;charset=utf-8;");
}

/**
 * Exports task grading matrix to Microsoft Excel (.xlsx) with universal student profile resolution.
 * 
 * @param {Object} task The task object containing title, rubricSteps, etc.
 * @param {Array<Object>} submissions Array of student submissions with resolved profiles and evaluations.
 * @param {string} [filename]
 * @returns {Promise<Blob>}
 */
export async function exportTaskGradingToExcel(task, submissions = [], filename) {
  const taskTitle = task?.title ? task.title.replace(/[/\\?%*:|"<> ]/g, '_') : 'Task';
  const cleanFilename = filename || `Task_${taskTitle}_Grading_Results.xlsx`;
  const rubricSteps = task?.rubricSteps || [];

  const stepHeaders = [];
  rubricSteps.forEach((step, idx) => {
    const stepNum = step.stepNumber || idx + 1;
    stepHeaders.push(`Step ${stepNum}: ${step.title || 'Milestone'}`);
    stepHeaders.push(`Step ${stepNum} Explanation`);
  });

  const headers = [
    'Student Display Name',
    'Student Email',
    'Class / Cohort',
    'Programme',
    'Submission Status',
    'Attempts',
    'Duration (mins)',
    'Effective Score',
    'Max Score',
    'Teacher Override Score',
    'Teacher Remarks',
    'AI Assessment Summary',
    'Google Drive Link',
    ...stepHeaders,
  ];

  const rows = submissions.map(sub => {
    const evalData = sub.evaluation || {};
    const stepOverrides = sub.teacherOverride?.stepOverrides || {};
    const effectiveScore = typeof sub.teacherOverride?.manualScore === 'number'
      ? sub.teacherOverride.manualScore
      : (typeof sub.effectiveScore === 'number' ? sub.effectiveScore : (evalData.finalScore ?? ''));

    const durationMins = typeof sub.durationSeconds === 'number'
      ? Math.round((sub.durationSeconds / 60) * 10) / 10
      : '';

    const stepColumns = [];
    rubricSteps.forEach((step, idx) => {
      const stepNum = step.stepNumber || idx + 1;
      const stepRes = (evalData.stepResults || []).find(r => Number(r.stepNumber) === Number(stepNum)) || (evalData.stepResults || [])[idx];
      const override = stepOverrides[stepNum] || stepOverrides[String(stepNum)] || null;

      if (!stepRes && !override) {
        stepColumns.push('-');
        stepColumns.push('');
        return;
      }

      const maxPts = Number(step.points ?? stepRes?.maxPoints ?? 0);
      const scoreAwarded =
        override?.scoreAwarded !== undefined && override?.scoreAwarded !== null
          ? override.scoreAwarded
          : stepRes?.scoreAwarded;
      const status = override?.status || stepRes?.status || 'evaluated';
      const explanation =
        override?.teacherFeedback ||
        stepRes?.feedback ||
        stepRes?.evidenceObserved ||
        '';

      const scoreCell =
        typeof scoreAwarded === 'number'
          ? maxPts > 0
            ? `${scoreAwarded} / ${maxPts} pts (${status})`
            : `${scoreAwarded} pts (${status})`
          : status;

      stepColumns.push(scoreCell);
      stepColumns.push(explanation);
    });

    const studentEmail = sub.email || sub.studentEmail || sub.userEmail || sub.studentMail || sub.profile?.email || sub.profile?.studentEmail || '';
    const studentName = sub.displayName || sub.studentName || sub.name || sub.profile?.studentName || sub.profile?.displayName || sub.profile?.name || (studentEmail || 'Unknown');
    const studentCohort = sub.cohort || sub.studentClass || sub.class || sub.className || sub.profile?.studentClass || sub.profile?.class || sub.profile?.cohort || '';
    const programme = sub.programme || sub.program || sub.profile?.programme || sub.profile?.program || '';

    return [
      studentName,
      studentEmail,
      studentCohort,
      programme,
      sub.status || 'not_started',
      sub.attemptsCount || 0,
      durationMins,
      effectiveScore,
      task?.maxScore ?? 100,
      sub.teacherOverride?.manualScore ?? '',
      sub.teacherOverride?.teacherComment || '',
      evalData.overallSummary || '',
      sub.driveWebViewLink || '',
      ...stepColumns,
    ];
  });

  return exportToExcel(headers, rows, cleanFilename);
}

/**
 * Exports plain text to a text file.
 * 
 * @param {string} text - Text content
 * @param {string} filename - Output filename
 */
export function exportToText(text, filename = "export.txt") {
  downloadFile(text, filename, "text/plain;charset=utf-8;");
}

