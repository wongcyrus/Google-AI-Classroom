import { formatAiCost, formatBytes, formatStorageCost } from './formatters';
import { exportToExcel } from './exportUtils';

/**
 * Converts aggregated AI and Cloud Storage cost summary into an RFC 4180 compliant CSV string.
 * 
 * @param {object} summary - Aggregated cost summary object from aggregateAiCost.
 * @param {object} metadata - Class and report metadata.
 * @returns {string} CSV content string.
 */
export function generateAiCostCsv(summary, metadata = {}) {
  const { className = 'N/A', classId = 'N/A', generatedAt = new Date().toISOString() } = metadata;

  const escapeCsv = (val) => {
    if (val === null || val === undefined) return '""';
    let str = String(val);
    // Neutralize spreadsheet formula injection (=, +, -, @, tab, CR)
    if (/^[=+\-@\t\r]/.test(str)) {
      str = `'${str}`;
    }
    return `"${str.replace(/"/g, '""')}"`;
  };

  const lines = [];

  // Report Header & Meta
  lines.push(`"=== AI COST BREAKDOWN & AUDIT REPORT ==="`);
  lines.push(`"Class Name",${escapeCsv(className)},"Class ID",${escapeCsv(classId)}`);
  lines.push(`"Generated At",${escapeCsv(generatedAt)},"Total Jobs Analyzed",${summary.totalJobs || 0}`);
  lines.push(`"Total AI Spend",${escapeCsv(formatAiCost(summary.totalCost))},"Class Quota",${escapeCsv('$' + (summary.classQuota || 10).toFixed(2))},"Quota Utilized",${escapeCsv((summary.quotaPercentage || 0) + '%')}`);
  if (summary.storageSummary) {
    lines.push(`"Est. Monthly Storage Cost",${escapeCsv(formatStorageCost(summary.storageSummary.totalStorageBytes, summary.storageSummary.storageRatePerGibMonth))},"Total Storage Used",${escapeCsv(formatBytes(summary.storageSummary.totalStorageBytes))},"Storage Quota",${escapeCsv(formatBytes(summary.storageSummary.storageQuotaBytes))}`);
    lines.push(`"Combined Cloud Spend (AI + Storage/mo)",${escapeCsv(formatAiCost(summary.combinedTotalMonthlyCost || summary.totalCost))},"Storage Rate",${escapeCsv('$' + summary.storageSummary.storageRatePerGibMonth + '/GiB-mo')},"Region",${escapeCsv(summary.storageSummary.storageRegion)}`);
  }
  lines.push(`"Total Tokens",${summary.totalTokens || 0},"Input Tokens",${summary.totalInputTokens || 0},"Output Tokens",${summary.totalOutputTokens || 0}`);
  lines.push(`"Job Reliability",${escapeCsv((summary.successRate || 100).toFixed(1) + '% Success')},"Completed",${summary.completedJobs || 0},"Failed",${summary.failedJobs || 0},"Blocked",${summary.blockedJobs || 0}`);
  lines.push('');

  // Storage Section (if available)
  if (summary.storageSummary && summary.storageSummary.byStorageCategory) {
    lines.push(`"--- CLOUD STORAGE BREAKDOWN BY ASSET TYPE ---"`);
    lines.push(`"Asset Category","Allocated Bytes","Formatted Size","Est. Monthly Cost (USD)","Share of Storage"`);
    summary.storageSummary.byStorageCategory.forEach(c => {
      lines.push([
        escapeCsv(c.label || c.key),
        c.bytes,
        escapeCsv(formatBytes(c.bytes)),
        escapeCsv(formatStorageCost(c.bytes, summary.storageSummary.storageRatePerGibMonth)),
        escapeCsv((c.percentage || 0).toFixed(1) + '%')
      ].join(','));
    });
    lines.push('');
  }

  // Section 1: Breakdown by AI Model
  lines.push(`"--- COST BREAKDOWN BY MODEL ---"`);
  lines.push(`"Model","Job Count","Input Tokens","Output Tokens","Total Tokens","Total Cost (USD)","Share of Total"`);
  (summary.byModel || []).forEach(m => {
    lines.push([
      escapeCsv(m.model),
      m.count,
      m.inputTokens,
      m.outputTokens,
      m.inputTokens + m.outputTokens,
      escapeCsv(formatAiCost(m.cost)),
      escapeCsv((m.percentage || 0).toFixed(1) + '%')
    ].join(','));
  });
  lines.push('');

  // Section 2: Breakdown by Job Type
  lines.push(`"--- COST BREAKDOWN BY JOB TYPE ---"`);
  lines.push(`"Job Type / Category","Job Count","Input Tokens","Output Tokens","Total Tokens","Total Cost (USD)","Share of Total"`);
  (summary.byJobType || []).forEach(j => {
    lines.push([
      escapeCsv(j.jobType),
      j.count,
      j.inputTokens,
      j.outputTokens,
      j.inputTokens + j.outputTokens,
      escapeCsv(formatAiCost(j.cost)),
      escapeCsv((j.percentage || 0).toFixed(1) + '%')
    ].join(','));
  });
  lines.push('');

  // Section 3: Breakdown by Student
  lines.push(`"--- STUDENT USAGE BREAKDOWN ---"`);
  lines.push(`"Student Name","Student Email","Class / Cohort","Programme","Student UID","Job Count","Input Tokens","Output Tokens","Total Tokens","Total Cost (USD)","Share of Class Spend"`);
  (summary.byStudent || []).forEach(s => {
    const sEmail = s.studentEmail || (s.studentUid?.includes('@') ? s.studentUid : '');
    const sName = s.studentName || s.displayName || sEmail || 'Unknown Student';
    lines.push([
      escapeCsv(sName),
      escapeCsv(sEmail || s.studentUid || 'N/A'),
      escapeCsv(s.studentClass || s.cohort || ''),
      escapeCsv(s.programme || ''),
      escapeCsv(s.studentUid || 'N/A'),
      s.jobCount,
      s.inputTokens,
      s.outputTokens,
      s.totalTokens,
      escapeCsv(formatAiCost(s.cost)),
      escapeCsv((s.percentageOfClass || 0).toFixed(1) + '%')
    ].join(','));
  });
  lines.push('');

  // Section 4: Itemized Audit Trail (Filtered Jobs)
  lines.push(`"--- ITEMIZED AI JOBS AUDIT LOG ---"`);
  lines.push(`"Timestamp","Job ID","Student Name","Student Email","Job Type","Model Used","Status","Input Tokens","Output Tokens","Cost (USD)"`);
  (summary.filteredJobs || []).forEach(job => {
    const jobTime = job.timestamp?.toDate
      ? job.timestamp.toDate().toISOString()
      : (job.timestamp ? new Date(job.timestamp).toISOString() : 'N/A');

    const usage = job.usage || {};
    const inputTokens = usage.inputTokens ?? usage.promptTokenCount ?? 0;
    const outputTokens = usage.outputTokens ?? usage.candidatesTokenCount ?? 0;
    const studentEmail = job.studentEmail || job.email || job.userEmail || (job.studentUid?.includes('@') ? job.studentUid : '');
    const studentName = job.displayName || job.studentName || job.name || (studentEmail || 'N/A');

    lines.push([
      escapeCsv(jobTime),
      escapeCsv(job.id || 'N/A'),
      escapeCsv(studentName),
      escapeCsv(studentEmail || 'N/A'),
      escapeCsv(job.jobType || 'N/A'),
      escapeCsv(job.modelUsed || 'gemini-3.5-flash-lite'),
      escapeCsv(job.status || 'unknown'),
      inputTokens,
      outputTokens,
      escapeCsv(formatAiCost(job.cost))
    ].join(','));
  });

  return lines.join('\r\n');
}

/**
 * Triggers a browser download of the generated CSV file.
 * 
 * @param {string} csvContent - CSV string data.
 * @param {string} filename - Download file name.
 */
export function downloadCsvFile(csvContent, filename = 'ai_cost_report.csv') {
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', filename);
  link.style.visibility = 'hidden';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

/**
 * Exports AI Cost report directly to a Microsoft Excel (.xlsx) workbook.
 *
 * @param {object} summary 
 * @param {object} metadata 
 * @returns {Promise<Blob>}
 */
export async function exportAiCostToExcel(summary, metadata = {}) {
  const { className = 'N/A', classId = 'N/A', generatedAt = new Date().toISOString() } = metadata;
  const headers = ['Category', 'Field 1', 'Field 2', 'Field 3', 'Field 4', 'Field 5', 'Field 6', 'Field 7', 'Field 8', 'Field 9', 'Field 10'];

  const rows = [];
  rows.push(['REPORT', 'AI & Cloud Storage Cost Breakdown & Audit', '', '', '', '', '', '', '', '']);
  rows.push(['METADATA', 'Class Name', className, 'Class ID', classId, 'Generated At', generatedAt, 'Total Jobs', summary.totalJobs || 0, '', '']);
  rows.push(['METADATA', 'Total AI Spend', formatAiCost(summary.totalCost), 'Class Quota', '$' + (summary.classQuota || 10).toFixed(2), 'Quota Utilized', (summary.quotaPercentage || 0) + '%', '', '', '']);
  if (summary.storageSummary) {
    rows.push(['METADATA', 'Est. Monthly Storage', formatStorageCost(summary.storageSummary.totalStorageBytes, summary.storageSummary.storageRatePerGibMonth), 'Storage Used', formatBytes(summary.storageSummary.totalStorageBytes), 'Storage Quota', formatBytes(summary.storageSummary.storageQuotaBytes), 'Combined Cloud Spend', formatAiCost(summary.combinedTotalMonthlyCost || summary.totalCost), '']);
  }
  rows.push(['', '', '', '', '', '', '', '', '', '']);

  // Cloud Storage Section (if available)
  if (summary.storageSummary && summary.storageSummary.byStorageCategory) {
    rows.push(['BY STORAGE ASSET', 'Asset Category', 'Allocated Bytes', 'Formatted Size', 'Est. Monthly Cost (USD)', 'Share of Class Storage', '', '', '', '']);
    summary.storageSummary.byStorageCategory.forEach(c => {
      rows.push([
        'STORAGE_ROW',
        c.label || c.key,
        c.bytes,
        formatBytes(c.bytes),
        formatStorageCost(c.bytes, summary.storageSummary.storageRatePerGibMonth),
        (c.percentage || 0).toFixed(1) + '%',
        '',
        '',
        '',
        ''
      ]);
    });
    rows.push(['', '', '', '', '', '', '', '', '', '']);
  }

  rows.push(['BY MODEL', 'Model', 'Job Count', 'Input Tokens', 'Output Tokens', 'Total Tokens', 'Total Cost (USD)', 'Share of Total', '', '']);
  (summary.byModel || []).forEach(m => {
    rows.push([
      'MODEL_ROW',
      m.model,
      m.count,
      m.inputTokens,
      m.outputTokens,
      m.inputTokens + m.outputTokens,
      formatAiCost(m.cost),
      (m.percentage || 0).toFixed(1) + '%',
      '',
      ''
    ]);
  });
  rows.push(['', '', '', '', '', '', '', '', '', '']);

  rows.push(['BY JOB TYPE', 'Job Type', 'Job Count', 'Input Tokens', 'Output Tokens', 'Total Tokens', 'Total Cost (USD)', 'Share of Total', '', '']);
  (summary.byJobType || []).forEach(j => {
    rows.push([
      'JOB_TYPE_ROW',
      j.jobType,
      j.count,
      j.inputTokens,
      j.outputTokens,
      j.inputTokens + j.outputTokens,
      formatAiCost(j.cost),
      (j.percentage || 0).toFixed(1) + '%',
      '',
      ''
    ]);
  });
  rows.push(['', '', '', '', '', '', '', '', '', '']);

  rows.push(['BY STUDENT', 'Student Name', 'Student Email', 'Class / Cohort', 'Programme', 'Student UID', 'Job Count', 'Input Tokens', 'Output Tokens', 'Total Tokens', 'Total Cost (USD)']);
  (summary.byStudent || []).forEach(s => {
    const sEmail = s.studentEmail || (s.studentUid?.includes('@') ? s.studentUid : '');
    const sName = s.studentName || s.displayName || sEmail || 'Unknown Student';
    rows.push([
      'STUDENT_ROW',
      sName,
      sEmail || s.studentUid || 'N/A',
      s.studentClass || s.cohort || '',
      s.programme || '',
      s.studentUid || 'N/A',
      s.jobCount,
      s.inputTokens,
      s.outputTokens,
      s.totalTokens,
      formatAiCost(s.cost)
    ]);
  });
  rows.push(['', '', '', '', '', '', '', '', '', '']);

  rows.push(['AUDIT LOG', 'Timestamp', 'Job ID', 'Student Name', 'Student Email', 'Job Type', 'Model Used', 'Status', 'Input Tokens', 'Output Tokens', 'Cost (USD)']);
  (summary.filteredJobs || []).forEach(job => {
    const jobTime = job.timestamp?.toDate
      ? job.timestamp.toDate().toISOString()
      : (job.timestamp ? new Date(job.timestamp).toISOString() : 'N/A');
    const usage = job.usage || {};
    const inputTokens = usage.inputTokens ?? usage.promptTokenCount ?? 0;
    const outputTokens = usage.outputTokens ?? usage.candidatesTokenCount ?? 0;
    const studentEmail = job.studentEmail || job.email || job.userEmail || (job.studentUid?.includes('@') ? job.studentUid : '');
    const studentName = job.displayName || job.studentName || job.name || (studentEmail || 'N/A');

    rows.push([
      'AUDIT_ROW',
      jobTime,
      job.id || 'N/A',
      studentName,
      studentEmail || 'N/A',
      job.jobType || 'N/A',
      job.modelUsed || 'gemini-3.5-flash-lite',
      job.status || 'unknown',
      inputTokens,
      outputTokens,
      formatAiCost(job.cost)
    ]);
  });

  const filename = `cost_report_${classId}_${new Date().toISOString().split('T')[0]}.xlsx`;
  return exportToExcel(headers, rows, filename);
}

