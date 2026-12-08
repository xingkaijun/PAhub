import { mergeContinuousComments } from '../lib/audit-merge';
import React, { useState, useMemo, useEffect, useRef } from 'react';
import { useStore } from '../store';
import { describeAuditEntry } from '../lib/auditLogDescribe';
import type { AuditEntry } from '../types';
import { mergeNewest } from '../lib/audit-merge';
import { actorLabel, actorOptions, filterActor, actorExport, spreadsheetCell } from '../lib/auditActors';
import {
    Calendar,
    Download,
    Copy,
    FileText,
    Printer,
    Check,
    Table2,
    ClipboardCheck,
    Database,
    HardDrive,
    Layers,
    RefreshCw,
} from 'lucide-react';
import { format, isWithinInterval, startOfDay, endOfDay, parseISO, addDays } from 'date-fns';
import { WorkbenchCard, WorkbenchCardGrid } from './nbins/WorkbenchCard';
import { EmptyState } from './nbins/EmptyState';
import { SkeletonRows } from './nbins/Skeleton';
import { useToast } from './nbins/Toast';

// 状态转换筛选定义
const TRANSITION_FILTERS = [
    { key: 'pending-review', label: 'Pending → Review', tone: 'orange' as const, match: (detail: string) => /Status:.*Pending.*->.*Review/i.test(detail) },
    { key: 'review-sentout', label: 'Review → Sent Out', tone: 'warn' as const, match: (detail: string) => /Status:.*Review.*->.*Waiting/i.test(detail) },
    { key: 'sentout-review', label: 'Sent Out → Review', tone: 'danger' as const, match: (detail: string) => /Status:.*Waiting.*->.*Review/i.test(detail) },
    { key: 'approved', label: 'Approved', tone: 'success' as const, match: (detail: string) => /Status:.*->.*Approved/i.test(detail) },
    { key: 'builder-reply', label: 'Builder Reply', tone: 'accent' as const, className: 'logKpiCard--indigo', match: (detail: string) => /^Builder replies imported:/i.test(detail) },
] as const;

// 本地日志与服务端写入日志统一成同一行形状，表格 / CSV / Copy / PDF 全部复用
interface ChangeRow {
    eventId?: number;
    actorId?: string | null;
    actorName?: string | null;
    date: string;
    time: string;
    occurredAt: number;
    drawingId: string;
    drawingNo: string;
    drawingTitle: string;
    customId: string;
    eventType: string;
    detail: string;
    note: string;
}

const eventBadgeClass = (eventType: string) => {
    if (eventType === 'Change' || eventType === 'Status') return 'statusBadge statusBadge--info';
    if (eventType === 'Comments') return 'statusBadge statusBadge--warn';
    if (eventType === 'Builder Reply') return 'statusBadge statusBadge--indigo';
    if (eventType === 'Received') return 'statusBadge statusBadge--success';
    return 'statusBadge statusBadge--sent';
};

export const DailyLogReport: React.FC = () => {
    const { data, activeProjectId, loadAuditLog } = useStore();
    const kjx = useStore(state => state.session?.mode === 'kjx');
    const toast = useToast();
    const [selectedActor, setSelectedActor] = useState('');
    useEffect(() => { setSelectedActor(''); }, [activeProjectId, kjx]);
    const activeProject = data.projects.find(p => p.id === activeProjectId);

    const today = format(new Date(), 'yyyy-MM-dd');
    const last7Start = format(addDays(new Date(), -6), 'yyyy-MM-dd');
    const last30Start = format(addDays(new Date(), -29), 'yyyy-MM-dd');
    const [startDate, setStartDate] = useState<string>(today);
    const [endDate, setEndDate] = useState<string>(today);
    const [isGeneratingPDF, setIsGeneratingPDF] = useState(false);
    const [showTransmittalTable, setShowTransmittalTable] = useState(false);
    const [tableCopied, setTableCopied] = useState(false);
    // 状态转换筛选：空集 = 全部显示
    const [selectedTransitions, setSelectedTransitions] = useState<Set<string>>(new Set());

    // 数据源：local = 客户端 statusHistory 快照，server = 真正落库的写入日志
    const [source, setLogSource] = useState<'local' | 'server'>(kjx ? 'server' : 'local');
    const logSource = kjx ? 'server' : source;
    const [serverEntries, setServerEntries] = useState<AuditEntry[]>([]);
    const [serverLoading, setServerLoading] = useState(false);
    const [serverError, setServerError] = useState<string | null>(null);
    const [serverTruncated, setServerTruncated] = useState(false);
    const [expandRaw, setExpandRaw] = useState(true);
    const [nextCursor, setNextCursor] = useState<string>();
    const [refreshVersion, setRefreshVersion] = useState(0);
    const generation = useRef(0), loadingMore = useRef(false), queryKey = useRef(''), loadedOnce = useRef(false);

    useEffect(() => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const changed = (event: Event) => {
            if ((event as CustomEvent).detail?.projectId !== activeProjectId || timer) return;
            timer = setTimeout(() => { timer = undefined; setRefreshVersion(v => v + 1); }, 1000);
        };
        window.addEventListener('pahub:project-changed', changed);
        return () => { clearTimeout(timer); window.removeEventListener('pahub:project-changed', changed); };
    }, [activeProjectId]);

    const loadMore = async () => {
        if (!activeProjectId || !nextCursor || loadingMore.current || serverLoading) return;
        const version = generation.current;
        loadingMore.current = true;
        setServerLoading(true);
        const result = await loadAuditLog(
            activeProjectId,
            startOfDay(parseISO(startDate)).toISOString(),
            addDays(startOfDay(parseISO(endDate)), 1).toISOString(),
            nextCursor
        );
        loadingMore.current = false;
        if (version !== generation.current) return;
        if (!result.error) {
            setServerEntries(entries => {
                const ids = new Set(entries.map(e => e.id));
                return [...entries, ...result.entries.filter(e => !ids.has(e.id))];
            });
            setNextCursor(result.nextCursor);
            setServerTruncated(result.truncated);
        }
        setServerError(result.error || null);
        setServerLoading(false);
    };

    // 把「本地日」边界折算成 UTC 时刻再请求：直接按 UTC 日分组会把 +08:00 的一天从早上 8 点切开
    useEffect(() => {
        if (logSource !== 'server' || !activeProjectId) return;

        let cancelled = false;
        const key = [logSource, activeProjectId, startDate, endDate].join('|');
        // A live change only adds the newest entries on top: pages already loaded with "Load more" stay.
        const merge = queryKey.current === key && loadedOnce.current;
        queryKey.current = key;
        if (!merge) {
            generation.current++;
            loadedOnce.current = false;
            setNextCursor(undefined);
            setServerEntries([]);
        }
        const fromISO = startOfDay(parseISO(startDate)).toISOString();
        const toISO = addDays(startOfDay(parseISO(endDate)), 1).toISOString();

        if (!merge) setServerLoading(true);
        setServerError(null);
        const version = generation.current;
        loadAuditLog(activeProjectId, fromISO, toISO).then(result => {
            if (cancelled || version !== generation.current) return;
            if (merge) {
                if (!result.error) setServerEntries(entries => mergeNewest(entries, result.entries));
            } else {
                setServerEntries(result.entries);
                setServerTruncated(result.truncated);
                setNextCursor(result.nextCursor);
                loadedOnce.current = !result.error;
            }
            setServerError(result.error || null);
            setServerLoading(false);
        });

        return () => { cancelled = true; };
    }, [logSource, activeProjectId, startDate, endDate, loadAuditLog, refreshVersion]);

    // 数据聚合引擎（transition 筛选前，供 KPI 计数与筛选共用）
    const baseChanges = useMemo(() => {
        if (!activeProject) return [] as ChangeRow[];

        if (logSource === 'server') {
            const drawingById = new Map(activeProject.drawings.map(d => [d.id, d]));
            const rows: ChangeRow[] = serverEntries.map(entry => {
                const at = parseISO(entry.createdAt);
                const drawing = drawingById.get(entry.drawingId);
                return {
                    date: format(at, 'yyyy-MM-dd'),
                    time: format(at, 'HH:mm:ss'),
                    occurredAt: at.getTime(),
                    eventId: Number(entry.id),
                    drawingId: entry.drawingId,
                    // 图纸已删除时回落到日志里冗余的快照值
                    drawingNo: drawing?.drawingNo || entry.drawingNo,
                    drawingTitle: drawing?.title || '',
                    customId: drawing?.customId || entry.customId,
                    eventType: entry.action === 'STATUS' ? 'Status' : entry.action === 'BUILDER_REPLY' ? 'Builder Reply' : 'Comments',
                    detail: describeAuditEntry(entry),
                    note: entry.source,
                    ...(kjx ? { actorId: entry.actorId, actorName: entry.actorName } : {}),
                };
            });

            // 合并需要从旧到新扫描，展示再倒序
            const ascending = [...rows].reverse().sort((a, b) => a.occurredAt - b.occurredAt);
            const shaped = expandRaw ? rows : mergeContinuousComments(ascending);
            return shaped.sort((a, b) => b.occurredAt - a.occurredAt || (b.eventId || 0) - (a.eventId || 0));
        }

        const dateStart = startOfDay(parseISO(startDate));
        const dateEnd = endOfDay(parseISO(endDate));

        const changes: ChangeRow[] = [];

        // 遍历所有图纸
        activeProject.drawings.forEach(drawing => {
            // 1. 从 statusHistory 提取
            (drawing.statusHistory || []).forEach(history => {
                const historyDate = parseISO(history.createdAt);
                if (isWithinInterval(historyDate, { start: dateStart, end: dateEnd })) {
                    changes.push({
                        date: format(historyDate, 'yyyy-MM-dd'),
                        time: format(historyDate, 'HH:mm:ss'),
                        occurredAt: historyDate.getTime(),
                        drawingId: drawing.id,
                        drawingNo: drawing.drawingNo,
                        drawingTitle: drawing.title || '',
                        customId: drawing.customId,
                        eventType: 'Change',
                        detail: history.content,
                        note: ''
                    });
                }
            });

            // 2. 从 logs (Transmittal) 提取
            (drawing.logs || []).forEach(log => {
                // 检查 receivedDate
                if (log.receivedDate) {
                    const receivedDate = parseISO(log.receivedDate);
                    if (isWithinInterval(receivedDate, { start: dateStart, end: dateEnd })) {
                        changes.push({
                            date: format(receivedDate, 'yyyy-MM-dd'),
                            time: format(receivedDate, 'HH:mm:ss'),
                            occurredAt: receivedDate.getTime(),
                            drawingId: drawing.id,
                            drawingNo: drawing.drawingNo,
                            drawingTitle: drawing.title || '',
                            customId: drawing.customId,
                            eventType: 'Received',
                            detail: `Version: ${log.version}, Comments: ${log.commentCount}`,
                            note: log.dueDate ? `Due: ${log.dueDate}` : ''
                        });
                    }
                }

                // 检查 sentDate
                if (log.sentDate) {
                    const sentDate = parseISO(log.sentDate);
                    if (isWithinInterval(sentDate, { start: dateStart, end: dateEnd })) {
                        changes.push({
                            date: format(sentDate, 'yyyy-MM-dd'),
                            time: format(sentDate, 'HH:mm:ss'),
                            occurredAt: sentDate.getTime(),
                            drawingId: drawing.id,
                            drawingNo: drawing.drawingNo,
                            drawingTitle: drawing.title || '',
                            customId: drawing.customId,
                            eventType: 'Sent',
                            detail: `Version: ${log.version}`,
                            note: ''
                        });
                    }
                }
            });
        });

        // 按时间正序排列（旧到新，方便合并）
        const sortedChanges = changes.sort((a, b) => a.occurredAt - b.occurredAt);

        // 合并同一分钟内相同图纸的 Comments 变更
        const mergedChanges: ChangeRow[] = [];
        const mergeMap = new Map<string, ChangeRow>();

        sortedChanges.forEach((change) => {
            // 只合并 Change 类型且包含 Comments 的记录
            if (change.eventType === 'Change' && change.detail.includes('Comments:')) {
                const timeKey = change.time.substring(0, 5); // HH:mm (精确到分钟)
                const key = `${change.date}-${change.drawingNo}-${timeKey}`;

                if (mergeMap.has(key)) {
                    // 合并：提取最终状态
                    const existing = mergeMap.get(key)!;
                    const newValue = change.detail.match(/Comments: .+ -> (.+)$/)?.[1];
                    if (newValue) {
                        // 保留初始状态，更新最终状态
                        const initialValue = existing.detail.match(/Comments: (.+) ->/)?.[1];
                        existing.detail = existing.detail.replace(/Comments: .+ -> .+/, `Comments: ${initialValue} -> ${newValue}`);
                        existing.time = change.time; // 使用最后一次修改的时间
                        existing.date = change.date;
                        existing.occurredAt = change.occurredAt;
                    }
                } else {
                    mergeMap.set(key, change);
                    mergedChanges.push(change);
                }
            } else {
                // 非 Comments 变更或其他类型，直接添加
                mergedChanges.push(change);
            }
        });

        // 按时间倒序排列（新到旧）
        return mergedChanges.sort((a, b) => b.occurredAt - a.occurredAt);
    }, [activeProject, startDate, endDate, logSource, serverEntries, expandRaw, kjx]);

    const actors = useMemo(() => actorOptions(serverEntries), [serverEntries]);
    const actorScopedChanges = useMemo(
        () => (kjx ? filterActor(baseChanges, selectedActor) : baseChanges),
        [baseChanges, selectedActor, kjx]
    );
    const dailyChanges = useMemo(() => {
        if (selectedTransitions.size === 0) return actorScopedChanges;
        return actorScopedChanges.filter(change =>
            TRANSITION_FILTERS.some(f => selectedTransitions.has(f.key) && f.match(change.detail))
        );
    }, [actorScopedChanges, selectedTransitions]);

    const transitionCounts = useMemo(() => {
        const counts: Record<string, number> = {};
        for (const f of TRANSITION_FILTERS) counts[f.key] = 0;
        for (const row of actorScopedChanges) {
            for (const f of TRANSITION_FILTERS) {
                if (f.match(row.detail)) counts[f.key]++;
            }
        }
        return counts;
    }, [actorScopedChanges]);

    const toggleTransition = (key: string) => {
        const next = new Set(selectedTransitions);
        if (next.has(key)) next.delete(key); else next.add(key);
        setSelectedTransitions(next);
    };

    // 筛选出当天状态变为 Waiting Reply 或 Approved 的图纸（用于打印流转单）
    const transmittalDrawings = useMemo(() => {
        if (!activeProject) return [];
        const dateStart = startOfDay(parseISO(startDate));
        const dateEnd = endOfDay(parseISO(endDate));

        // 记录符合条件的图纸 ID 及其相关状态信息
        const validDrawingsMap = new Map<string, {
            time: string;
            drawingItem: typeof activeProject.drawings[0];
            finalStatus: string;
        }>();

        activeProject.drawings.forEach(drawing => {
            (drawing.statusHistory || []).forEach(history => {
                const historyDate = parseISO(history.createdAt);
                if (isWithinInterval(historyDate, { start: dateStart, end: dateEnd })) {
                    const anyMatch = history.content.match(/Status: .* -> (Waiting Reply|Approved)/i);
                    if (anyMatch) {
                        const newStatus = anyMatch[1];
                        // 如果同一天多次变更，保留最后一次匹配的
                        validDrawingsMap.set(drawing.id, {
                            time: format(historyDate, 'HH:mm'),
                            drawingItem: drawing,
                            finalStatus: newStatus
                        });
                    }
                }
            });
        });

        // 转换回数组形式，供打印渲染
        return Array.from(validDrawingsMap.values()).map(d => {
            const dwg = d.drawingItem;
            return {
                id: dwg.id,
                customId: dwg.customId,
                drawingNo: dwg.drawingNo,
                title: dwg.title || '',
                round: dwg.currentRound,
                openComments: dwg.manualOpenCommentsCount || 0,
                totalComments: dwg.manualCommentsCount || 0,
                isApproved: d.finalStatus === 'Approved' || dwg.status === 'Approved'
            };
        });
    }, [activeProject, startDate, endDate]);

    // Server 模式下导入的船厂回复（BUILDER_REPLY）也进 PDF：发文记录下方单列一节，沿用当前筛选
    const builderReplyRows = useMemo(
        () => dailyChanges.filter(change => change.eventType === 'Builder Reply'),
        [dailyChanges]
    );

    // 导出为 PDF：html2canvas-pro（支持 Tailwind v4 的 oklch 颜色）和 jsPDF 已打包进本地构建，按需动态加载（单独的 chunk），不依赖外网 CDN，纯内网也能用
    const handleDownloadPDF = async () => {
        setIsGeneratingPDF(true);
        try {
            const [{ default: html2canvas }, { jsPDF }] = await Promise.all([
                import('html2canvas-pro'),
                import('jspdf')
            ]);

            const printElement = document.getElementById('print-transmittal-area');
            if (!printElement) return;

            // 临时让它可见以便被 canvas 截取
            const originalClasses = printElement.className;
            printElement.className = "block absolute top-0 left-0 w-[794px] bg-white z-[9999] px-[15mm] py-[10mm] text-black";

            await new Promise(resolve => setTimeout(resolve, 400));

            const canvas = await html2canvas(printElement, {
                scale: 2,
                useCORS: true,
                logging: false,
                backgroundColor: '#ffffff'
            });

            printElement.className = originalClasses;

            const imgData = canvas.toDataURL('image/jpeg', 0.95);
            const pdf = new jsPDF('p', 'mm', 'a4');
            const pdfWidth = pdf.internal.pageSize.getWidth();
            const pdfHeight = (canvas.height * pdfWidth) / canvas.width;

            pdf.addImage(imgData, 'JPEG', 0, 0, pdfWidth, pdfHeight);
            if (kjx) {
                const pageHeight = pdf.internal.pageSize.getHeight();
                for (let offset = pageHeight; offset < pdfHeight; offset += pageHeight) {
                    pdf.addPage(); pdf.addImage(imgData, 'JPEG', 0, -offset, pdfWidth, pdfHeight);
                }
            }
            pdf.save(`Transmittal_Record_${startDate}_${endDate}.pdf`);

        } catch (error) {
            console.error('PDF export failed, falling back to browser print:', error);
            // 回退方案：使用浏览器打印（用户可选"另存为 PDF"）
            window.print();
        } finally {
            setIsGeneratingPDF(false);
        }
    };

    // 获取当前筛选条件文本
    const getFilterText = () => {
        if (selectedTransitions.size === 0) return 'All Types';
        return Array.from(selectedTransitions)
            .map(key => TRANSITION_FILTERS.find(f => f.key === key)?.label)
            .filter(Boolean)
            .join(', ');
    };

    // 导出为文本
    const handleCopyText = () => {
        const text = [
            `Change Log - ${startDate} ~ ${endDate}`,
            `Project: ${activeProject?.name || 'N/A'}`,
            `Source: ${logSource === 'server' ? 'Database writes' : 'Local snapshot'}`,
            `Filters: ${getFilterText()}`,
            `Total Events: ${dailyChanges.length}`,
            '',
            ...(kjx ? [actorExport<ChangeRow>(['Date', 'Time', 'ID', 'Drawing No', 'Title', 'Type', 'Detail', 'Note'], dailyChanges, c => [c.date, c.time, c.customId, c.drawingNo, c.drawingTitle, c.eventType, c.detail, c.note], false)] : [
                'Date\t\tTime\t\tID\t\tDrawing No\t\tTitle\t\tType\t\tDetail\t\tNote',
                ...dailyChanges.map(c =>
                    `${c.date}\t\t${c.time}\t\t${c.customId}\t\t${c.drawingNo}\t\t${c.drawingTitle}\t\t${c.eventType}\t\t${c.detail}\t\t${c.note}`
                )
            ])
        ].join('\n');

        navigator.clipboard.writeText(text);
        toast.success('Copied to clipboard');
    };

    // 导出为 CSV
    const handleExportCSV = () => {
        const csv = [
            ...(kjx ? [['Change Log:', `${startDate} ~ ${endDate}`], ['Project:', activeProject?.name || 'N/A'], ['Source:', logSource === 'server' ? 'Database writes' : 'Local snapshot'], ['Filters:', getFilterText()], ['Total Events:', String(dailyChanges.length)]].map(cells => cells.map(cell => '"' + spreadsheetCell(cell).replace(/"/g, '""') + '"').join(',')) : [
                `"Change Log:","${startDate} ~ ${endDate}"`,
                `"Project:","${activeProject?.name || 'N/A'}"`,
                `"Source:","${logSource === 'server' ? 'Database writes' : 'Local snapshot'}"`,
                `"Filters:","${getFilterText()}"`,
                `"Total Events:","${dailyChanges.length}"`
            ]),
            '',
            ...(kjx ? [actorExport<ChangeRow>(['Date', 'Time', 'ID', 'Drawing No', 'Title', 'Type', 'Detail', 'Note'], dailyChanges, c => [c.date, c.time, c.customId, c.drawingNo, c.drawingTitle, c.eventType, c.detail, c.note], true)] : [
                'Date,Time,ID,Drawing No,Title,Type,Detail,Note',
                ...dailyChanges.map(c =>
                    `"${c.date}",${c.time},"${c.customId}","${c.drawingNo}","${c.drawingTitle}","${c.eventType}","${c.detail}","${c.note}"`
                )
            ])
        ].join('\n');

        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = `daily_log_${startDate}_${endDate}.csv`;
        link.click();
    };

    // 复制 Transmittal 表格到剪贴板（保留 HTML 格式，粘贴到 Excel/邮件可保留表格结构）
    const handleCopyTable = async () => {
        const tableEl = document.getElementById('transmittal-copy-table');
        if (!tableEl) return;
        try {
            const htmlContent = tableEl.outerHTML;
            const blob = new Blob([htmlContent], { type: 'text/html' });
            await navigator.clipboard.write([
                new ClipboardItem({
                    'text/html': blob,
                    'text/plain': new Blob([tableEl.innerText], { type: 'text/plain' })
                })
            ]);
            setTableCopied(true);
            toast.success('Transmittal table copied');
            setTimeout(() => setTableCopied(false), 2000);
        } catch {
            // 回退方案：使用 Selection API
            const range = document.createRange();
            range.selectNodeContents(tableEl);
            const sel = window.getSelection();
            sel?.removeAllRanges();
            sel?.addRange(range);
            document.execCommand('copy');
            sel?.removeAllRanges();
            setTableCopied(true);
            toast.success('Transmittal table copied');
            setTimeout(() => setTableCopied(false), 2000);
        }
    };

    if (!activeProject) {
        return (
            <div className="logEmptyProject">
                <EmptyState
                    icon={<FileText size={22} />}
                    title="No project selected"
                    description="Please select a project first to view daily change logs."
                />
            </div>
        );
    }

    const dateRangeLabel = startDate === endDate ? startDate : `${startDate} ~ ${endDate}`;

    return (
        <div className="logRoot">
            {/* 正常视图 - 打印时隐藏 */}
            <div className="logRoot no-print">
                {/* Editorial Hero */}
                <header className="hero logHero">
                    <div className="heroMain">
                        <p className="eyebrow">Daily Change Log</p>
                        <h2>Daily <em>Logs</em></h2>
                        <p className="logHeroSub">
                            {activeProject.name} ·{' '}
                            {logSource === 'server'
                                ? 'Status and comment changes that actually landed in the database'
                                : 'Track changes based on Log Stream'}
                        </p>
                    </div>

                    <div className="logHeroActions">
                        <button
                            type="button"
                            onClick={() => setShowTransmittalTable(!showTransmittalTable)}
                            aria-pressed={showTransmittalTable}
                            className={`nbButton${showTransmittalTable ? ' isActive' : ''}`}
                        >
                            <Table2 size={14} aria-hidden="true" />
                            <span>{showTransmittalTable ? 'Hide Transmittal' : 'Transmittal Table'}</span>
                        </button>
                        <button
                            type="button"
                            onClick={handleCopyText}
                            className="nbButton"
                        >
                            <Copy size={14} aria-hidden="true" />
                            <span>Copy</span>
                        </button>
                        <button
                            type="button"
                            onClick={handleExportCSV}
                            title="Export CSV"
                            className="nbButton"
                        >
                            <Download size={14} aria-hidden="true" />
                            <span>CSV</span>
                        </button>
                        <button
                            type="button"
                            onClick={handleDownloadPDF}
                            disabled={isGeneratingPDF}
                            title="Export PDF / Print"
                            className="nbButton nbButton--primary"
                        >
                            <Printer size={14} className={isGeneratingPDF ? 'logSpin' : undefined} aria-hidden="true" />
                            <span>{isGeneratingPDF ? 'Generating...' : 'Export PDF'}</span>
                        </button>
                    </div>
                </header>

                {/* Controls Strip */}
                <section className="nbCard logControlBar" aria-label="Log Filters and Source">
                    <div className="logControlRow">
                        <div className="logControlGroup">
                            <div className="logDateRange">
                                <Calendar size={15} className="logDateIcon" aria-hidden="true" />
                                <label className="nbFilterField">
                                    <span>From</span>
                                    <input
                                        type="date"
                                        value={startDate}
                                        onChange={(e) => setStartDate(e.target.value)}
                                        className="nbDateInput"
                                    />
                                </label>
                                <span className="logDateArrow" aria-hidden="true">→</span>
                                <label className="nbFilterField">
                                    <span>To</span>
                                    <input
                                        type="date"
                                        value={endDate}
                                        onChange={(e) => setEndDate(e.target.value)}
                                        className="nbDateInput"
                                    />
                                </label>
                            </div>

                            <div className="logControlDivider" aria-hidden="true" />

                            <div className="modeButtons" role="group" aria-label="Date presets">
                                <button
                                    type="button"
                                    onClick={() => { setStartDate(today); setEndDate(today); }}
                                    className={`logPresetBtn${startDate === today && endDate === today ? ' isActive' : ''}`}
                                >
                                    Today
                                </button>
                                <button
                                    type="button"
                                    onClick={() => { setStartDate(last7Start); setEndDate(today); }}
                                    className={`logPresetBtn${startDate === last7Start && endDate === today ? ' isActive' : ''}`}
                                >
                                    Last 7d
                                </button>
                                <button
                                    type="button"
                                    onClick={() => { setStartDate(last30Start); setEndDate(today); }}
                                    className={`logPresetBtn${startDate === last30Start && endDate === today ? ' isActive' : ''}`}
                                >
                                    Last 30d
                                </button>
                            </div>
                        </div>

                        <div className="logControlGroup">
                            <span className="logFieldLabel">Source</span>
                            <div className="modeButtons">
                                {([
                                    { key: 'local' as const, label: 'Local', icon: HardDrive, title: 'Change snapshots recorded in this browser, including unsaved local edits' },
                                    { key: 'server' as const, label: 'Server', icon: Database, title: 'Changes actually written to the database: status changes and comment count changes' },
                                ]).filter(item => !kjx || item.key === 'server').map(({ key, label, icon: Icon, title }) => (
                                    <button
                                        key={key}
                                        type="button"
                                        onClick={() => setLogSource(key)}
                                        title={title}
                                        className={`modeButton${logSource === key ? ' isActive' : ''}`}
                                    >
                                        <Icon size={12} aria-hidden="true" />
                                        <span>{label}</span>
                                    </button>
                                ))}
                            </div>
                        </div>
                    </div>

                    {(logSource === 'server' || kjx) && (
                        <div className="logServerStrip">
                            {kjx && (
                                <label className="nbFilterField">
                                    <span>Actor</span>
                                    <select
                                        aria-label="Actor"
                                        value={selectedActor}
                                        onChange={event => setSelectedActor(event.target.value)}
                                        className="nbFilterSelect"
                                    >
                                        <option value="">All</option>
                                        {actors.map(person => (
                                            <option key={person.id} value={person.id}>{person.name}</option>
                                        ))}
                                    </select>
                                </label>
                            )}

                            {logSource === 'server' && (
                                <>
                                    <button
                                        type="button"
                                        className="nbButton"
                                        disabled={serverLoading}
                                        onClick={() => setRefreshVersion(v => v + 1)}
                                    >
                                        <RefreshCw size={12} className={serverLoading ? 'logSpin' : undefined} aria-hidden="true" />
                                        Refresh
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => setExpandRaw(!expandRaw)}
                                        title="Raw by default. Optional merge combines only consecutive events by the same person and drawing on the same day"
                                        className={`nbButton${expandRaw ? ' nbButton--primary' : ''}`}
                                    >
                                        <Layers size={12} aria-hidden="true" />
                                        {expandRaw ? 'Raw entries' : 'Merged consecutive'}
                                    </button>

                                    {serverLoading && (
                                        <span className="nbTag nbTag--muted">Loading…</span>
                                    )}
                                    {!serverLoading && serverError && (
                                        <span className="alert error" title={serverError}>
                                            ✕ Failed to load server log: {serverError}
                                        </span>
                                    )}
                                    {nextCursor && (
                                        <button
                                            type="button"
                                            className="nbButton"
                                            disabled={serverLoading}
                                            onClick={() => void loadMore()}
                                        >
                                            Load more
                                        </button>
                                    )}
                                    {!serverLoading && !serverError && serverTruncated && (
                                        <span className="alert warning">
                                            More records available — load more to include them in exports
                                        </span>
                                    )}
                                </>
                            )}
                        </div>
                    )}
                </section>

                {/* KPI Transition Cards (Single source of transition filtering) */}
                <WorkbenchCardGrid label="Log transition filters" className="logKpiGrid">
                    <WorkbenchCard
                        title="Total Events"
                        value={actorScopedChanges.length}
                        tone="accent"
                        index={0}
                        active={selectedTransitions.size === 0}
                        onClick={() => setSelectedTransitions(new Set())}
                        hint="Show all change events in the selected range"
                    >
                        <div className="logKpiCardMeta">{logSource === 'server' ? 'Database writes' : 'Local snapshot'}</div>
                    </WorkbenchCard>
                    {TRANSITION_FILTERS.map((f, idx) => (
                        <React.Fragment key={f.key}>
                            <WorkbenchCard
                                title={f.label}
                                value={transitionCounts[f.key] ?? 0}
                                tone={f.tone}
                                className={'className' in f ? f.className : undefined}
                                index={idx + 1}
                                active={selectedTransitions.has(f.key)}
                                onClick={() => toggleTransition(f.key)}
                                hint={`Filter by ${f.label}`}
                            >
                                <div className="logKpiCardMeta">
                                    {selectedTransitions.has(f.key) ? 'Filter active' : 'Click to filter'}
                                </div>
                            </WorkbenchCard>
                        </React.Fragment>
                    ))}
                </WorkbenchCardGrid>

                {/* Main Log Table */}
                <section className="logTableSection" aria-label="Change Log Entries">
                    <div className="tableTools logTableTools">
                        <div className="logMetaTags">
                            <span className="nbTag nbTag--accent">{dailyChanges.length} Events</span>
                            <span className="nbTag nbTag--muted nbMono">{dateRangeLabel}</span>
                            {selectedTransitions.size > 0 && (
                                <>
                                    <span className="nbTag">{getFilterText()}</span>
                                    <button
                                        type="button"
                                        className="nbLinkButton"
                                        onClick={() => setSelectedTransitions(new Set())}
                                    >
                                        Clear filters
                                    </button>
                                </>
                            )}
                        </div>
                        <div className="heroMeta">
                            <span>Project: {activeProject.name}</span>
                            <span>·</span>
                            <span>Source: {logSource === 'server' ? 'Database writes' : 'Local snapshot'}</span>
                        </div>
                    </div>

                    <div className="tableWrap logTableWrap">
                        <table className="dashboardTable logTable">
                            <thead>
                                <tr>
                                    <th className="logColDate">Date</th>
                                    <th className="logColTime">Time</th>
                                    <th className="logColId">ID</th>
                                    <th className="logColDrawingNo">Drawing No</th>
                                    <th className="logColTitle">Title</th>
                                    <th className="logColType">Type</th>
                                    <th className="logColDetail">Detail</th>
                                    {kjx && <th className="logColActor">Actor</th>}
                                    <th className="logColNote" title="Additional information like Due Date for Transmittals">Note</th>
                                </tr>
                            </thead>
                            <tbody>
                                {logSource === 'server' && serverLoading && dailyChanges.length === 0 ? (
                                    <SkeletonRows rows={6} columns={kjx ? 9 : 8} />
                                ) : dailyChanges.length === 0 ? (
                                    <tr>
                                        <td colSpan={kjx ? 9 : 8}>
                                            <EmptyState
                                                icon={<FileText size={22} />}
                                                title={
                                                    logSource === 'server' && serverError
                                                        ? 'Server log unavailable'
                                                        : selectedTransitions.size > 0
                                                            ? 'No matching transitions'
                                                            : 'No changes recorded for this date'
                                                }
                                                description={
                                                    logSource === 'server' && serverError
                                                        ? serverError
                                                        : selectedTransitions.size > 0
                                                            ? 'Clear the active KPI transition filters or select a wider date range.'
                                                            : 'Try selecting another date range or check project data.'
                                                }
                                                actionLabel={selectedTransitions.size > 0 ? 'Clear filters' : undefined}
                                                onAction={selectedTransitions.size > 0 ? () => setSelectedTransitions(new Set()) : undefined}
                                            />
                                        </td>
                                    </tr>
                                ) : (
                                    dailyChanges.map((change, idx) => (
                                        <tr key={change.eventId ?? idx} className="record-row">
                                            <td className="nbMono logTimeText">{change.date}</td>
                                            <td className="nbMono logTimeText">{change.time}</td>
                                            <td className="logIdText">{change.customId}</td>
                                            <td className="logDrawingNo">{change.drawingNo}</td>
                                            <td>
                                                <div className="logTitleText" title={change.drawingTitle}>
                                                    {change.drawingTitle}
                                                </div>
                                            </td>
                                            <td>
                                                <span className={eventBadgeClass(change.eventType)}>
                                                    {change.eventType}
                                                </span>
                                            </td>
                                            <td className="logDetailText">{change.detail}</td>
                                            {kjx && <td>{actorLabel(change)}</td>}
                                            <td className="logNoteText">{change.note}</td>
                                        </tr>
                                    ))
                                )}
                            </tbody>
                        </table>
                    </div>
                </section>

                {/* 可复制的 Transmittal 表格区域 */}
                {showTransmittalTable && (
                    <section className="nbCard logTransmittalCard" aria-label="Transmittal Record Table">
                        <div className="logTransmittalHead">
                            <div className="logTransmittalTitle">
                                <Table2 size={16} className="logTransmittalIcon" aria-hidden="true" />
                                <span>Transmittal Record — {dateRangeLabel}</span>
                                <span className="nbTag nbTag--accent">{transmittalDrawings.length} items</span>
                            </div>
                            <button
                                type="button"
                                onClick={handleCopyTable}
                                className={`nbButton${tableCopied ? ' nbButton--primary' : ''}`}
                            >
                                {tableCopied ? (
                                    <>
                                        <ClipboardCheck size={13} aria-hidden="true" />
                                        <span>Copied!</span>
                                    </>
                                ) : (
                                    <>
                                        <Copy size={13} aria-hidden="true" />
                                        <span>Copy Table</span>
                                    </>
                                )}
                            </button>
                        </div>

                        <div className="logTransmittalBody">
                            {transmittalDrawings.length === 0 ? (
                                <div className="tableWrap">
                                    <table id="transmittal-copy-table" className="dashboardTable logTransmittalTable" style={{ width: '100%', borderCollapse: 'collapse' }}>
                                        <thead>
                                            <tr>
                                                <th style={{ width: '56px', textAlign: 'center' }}>No.</th>
                                                <th style={{ width: '90px' }}>ID</th>
                                                <th style={{ width: '150px' }}>Drawing No.</th>
                                                <th>Title</th>
                                                <th style={{ width: '74px', textAlign: 'center' }}>Round</th>
                                                <th style={{ width: '90px', textAlign: 'center' }}>Open Cmt</th>
                                                <th style={{ width: '90px', textAlign: 'center' }}>Total Cmt</th>
                                                <th style={{ width: '106px', textAlign: 'center' }}>Approved</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            <tr>
                                                <td colSpan={8}>
                                                    <EmptyState
                                                        icon={<Table2 size={22} />}
                                                        title="No drawings processed"
                                                        description="No drawings transitioned to Waiting Reply or Approved in this date range."
                                                    />
                                                </td>
                                            </tr>
                                        </tbody>
                                    </table>
                                </div>
                            ) : (
                                <div className="tableWrap logTransmittalWrap">
                                    <table
                                        id="transmittal-copy-table"
                                        className="dashboardTable logTransmittalTable"
                                        style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}
                                    >
                                        <thead>
                                            <tr>
                                                <td colSpan={8} className="logTransmittalBanner" style={{ border: '1px solid #cbd5e1', padding: '8px 10px', backgroundColor: '#f8fafc', fontWeight: 'bold', fontSize: '14px' }}>
                                                    Document Transmittal Record
                                                </td>
                                            </tr>
                                            <tr className="logTransmittalMetaRow">
                                                <td colSpan={3} style={{ border: '1px solid #cbd5e1', padding: '6px 10px', backgroundColor: '#f8fafc', fontSize: '11px' }}>
                                                    <strong>Project:</strong> {activeProject.name}
                                                </td>
                                                <td colSpan={2} style={{ border: '1px solid #cbd5e1', padding: '6px 10px', backgroundColor: '#f8fafc', fontSize: '11px' }}>
                                                    <strong>Date:</strong> {dateRangeLabel}
                                                </td>
                                                <td colSpan={2} style={{ border: '1px solid #cbd5e1', padding: '6px 10px', backgroundColor: '#f8fafc', fontSize: '11px' }}>
                                                    <strong>Filters:</strong> {getFilterText()}
                                                </td>
                                                <td colSpan={1} style={{ border: '1px solid #cbd5e1', padding: '6px 10px', backgroundColor: '#f8fafc', fontSize: '11px' }}>
                                                    <strong>Total:</strong> {transmittalDrawings.length}
                                                </td>
                                            </tr>
                                            <tr>
                                                <th style={{ width: '56px', border: '1px solid #cbd5e1', padding: '6px 10px', backgroundColor: '#f1f5f9', textAlign: 'center' }}>No.</th>
                                                <th style={{ width: '90px', border: '1px solid #cbd5e1', padding: '6px 10px', backgroundColor: '#f1f5f9', textAlign: 'left' }}>ID</th>
                                                <th style={{ width: '150px', border: '1px solid #cbd5e1', padding: '6px 10px', backgroundColor: '#f1f5f9', textAlign: 'left' }}>Drawing No.</th>
                                                <th style={{ border: '1px solid #cbd5e1', padding: '6px 10px', backgroundColor: '#f1f5f9', textAlign: 'left' }}>Title</th>
                                                <th style={{ width: '74px', border: '1px solid #cbd5e1', padding: '6px 10px', backgroundColor: '#f1f5f9', textAlign: 'center' }}>Round</th>
                                                <th style={{ width: '90px', border: '1px solid #cbd5e1', padding: '6px 10px', backgroundColor: '#f1f5f9', textAlign: 'center' }}>Open Cmt</th>
                                                <th style={{ width: '90px', border: '1px solid #cbd5e1', padding: '6px 10px', backgroundColor: '#f1f5f9', textAlign: 'center' }}>Total Cmt</th>
                                                <th style={{ width: '106px', border: '1px solid #cbd5e1', padding: '6px 10px', backgroundColor: '#f1f5f9', textAlign: 'center' }}>Approved</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {transmittalDrawings.map((dwg, idx) => (
                                                <tr key={dwg.id} className="record-row">
                                                    <td className="nbMono" style={{ border: '1px solid #e2e8f0', padding: '6px 10px', textAlign: 'center', color: '#64748b' }}>{idx + 1}</td>
                                                    <td className="nbMono" style={{ border: '1px solid #e2e8f0', padding: '6px 10px', fontWeight: 'bold', textTransform: 'uppercase' as const }}>{dwg.customId}</td>
                                                    <td className="nbMono logDrawingNo" style={{ border: '1px solid #e2e8f0', padding: '6px 10px' }}>{dwg.drawingNo}</td>
                                                    <td style={{ border: '1px solid #e2e8f0', padding: '6px 10px' }}>{dwg.title}</td>
                                                    <td className="nbMono" style={{ border: '1px solid #e2e8f0', padding: '6px 10px', textAlign: 'center', fontWeight: 'bold' }}>{dwg.round}</td>
                                                    <td className="nbMono" style={{ border: '1px solid #e2e8f0', padding: '6px 10px', textAlign: 'center' }}>{dwg.openComments}</td>
                                                    <td className="nbMono" style={{ border: '1px solid #e2e8f0', padding: '6px 10px', textAlign: 'center' }}>{dwg.totalComments}</td>
                                                    <td style={{ border: '1px solid #e2e8f0', padding: '6px 10px', textAlign: 'center' }}>
                                                        {dwg.isApproved ? (
                                                            <span className="statusBadge statusBadge--success">✓ Approved</span>
                                                        ) : (
                                                            <span className="statusBadge statusBadge--neutral">Waiting</span>
                                                        )}
                                                    </td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            )}
                        </div>
                    </section>
                )}
            </div>

            {/* 隐藏的打印区域 - 图纸流转单 */}
            <div id="print-transmittal-area" className="hidden print:block absolute top-0 left-0 w-[794px] bg-white z-[9999] px-[15mm] py-[10mm] text-black">
                {/* 打印表头 Logo & Title */}
                <div className="flex justify-between items-end border-b-2 border-slate-900 pb-4 mb-6">
                    <div className="flex items-center">
                        <img
                            src="/pg-logo.jpg"
                            alt="PG SHIPMANAGEMENT PTE. LTD. Logo"
                            className="h-16 w-auto object-contain"
                        />
                    </div>
                    <div className="text-right">
                        <h2 className="text-2xl font-black text-slate-900 uppercase tracking-tight leading-none mb-1">
                            Document Transmittal Record
                        </h2>
                        <div className="text-sm font-bold text-slate-500 uppercase mt-2">
                            DATE: {startDate === endDate ? format(parseISO(startDate), 'dd MMM yyyy') : `${format(parseISO(startDate), 'dd MMM yyyy')} — ${format(parseISO(endDate), 'dd MMM yyyy')}`}
                        </div>
                    </div>
                </div>

                {/* 项目信息栏 */}
                <div className="flex justify-between items-center mb-6 px-4 py-3 bg-slate-50 border border-slate-200 rounded-lg">
                    <div className="flex items-center gap-3">
                        <span className="text-xs font-black text-slate-400 uppercase tracking-widest">Project Name:</span>
                        <span className="text-sm font-bold text-slate-900 uppercase">{activeProject.name}</span>
                    </div>
                    <div className="flex items-center gap-3">
                        <span className="text-xs font-black text-slate-400 uppercase tracking-widest">Total Items:</span>
                        <span className="text-sm font-bold text-slate-900">{transmittalDrawings.length}</span>
                    </div>
                </div>

                {kjx && (
                    <section id="print-actor-log" className="my-6">
                        <h3 className="font-bold">Daily Log — Actor: {actors.find(person => person.id === selectedActor)?.name || 'All'}</h3>
                        <table className="w-full border-collapse text-[10px]">
                            <thead>
                                <tr>
                                    {['Date', 'Time', 'Drawing No', 'Type', 'Detail', 'Actor'].map(header => (
                                        <th key={header} className="border p-2 text-left">{header}</th>
                                    ))}
                                </tr>
                            </thead>
                            <tbody>
                                {dailyChanges.map((row, index) => (
                                    <tr key={index}>
                                        {[row.date, row.time, row.drawingNo, row.eventType, row.detail, actorLabel(row)].map((cell, i) => (
                                            <td key={i} className="border p-2">{cell}</td>
                                        ))}
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </section>
                )}

                {/* 打印表格主体 */}
                <table className="w-full text-left border-collapse border border-slate-300">
                    <thead className="bg-slate-100">
                        <tr>
                            <th className="border border-slate-300 px-3 py-2 text-[10px] font-black uppercase text-slate-600 tracking-wider">No.</th>
                            <th className="border border-slate-300 px-3 py-2 text-[10px] font-black uppercase text-slate-600 tracking-wider">ID</th>
                            <th className="border border-slate-300 px-3 py-2 text-[10px] font-black uppercase text-slate-600 tracking-wider">Drawing No.</th>
                            <th className="border border-slate-300 px-3 py-2 text-[10px] font-black uppercase text-slate-600 tracking-wider">Title</th>
                            <th className="border border-slate-300 px-3 py-2 text-[10px] font-black uppercase text-slate-600 tracking-wider text-center">Round</th>
                            <th className="border border-slate-300 px-3 py-2 text-[10px] font-black uppercase text-slate-600 tracking-wider text-center">Open Cmt</th>
                            <th className="border border-slate-300 px-3 py-2 text-[10px] font-black uppercase text-slate-600 tracking-wider text-center">Total Cmt</th>
                            <th className="border border-slate-300 px-3 py-2 text-[10px] font-black uppercase text-slate-600 tracking-wider text-center">Approved</th>
                        </tr>
                    </thead>
                    <tbody>
                        {transmittalDrawings.length === 0 ? (
                            <tr>
                                <td colSpan={8} className="border border-slate-300 px-3 py-8 text-center text-xs font-bold text-slate-400 italic">
                                    No drawings processed (Waiting Reply / Approved) on this date.
                                </td>
                            </tr>
                        ) : (
                            transmittalDrawings.map((dwg, idx) => (
                                <tr key={dwg.id} className="text-[10px] font-medium text-slate-800">
                                    <td className="border border-slate-300 px-3 py-1.5 text-center text-slate-500 font-bold">{idx + 1}</td>
                                    <td className="border border-slate-300 px-3 py-1.5 font-bold uppercase">{dwg.customId}</td>
                                    <td className="border border-slate-300 px-3 py-1.5">{dwg.drawingNo}</td>
                                    <td className="border border-slate-300 px-3 py-1.5 leading-snug">{dwg.title}</td>
                                    <td className="border border-slate-300 px-3 py-1.5 text-center">{dwg.round}</td>
                                    <td className="border border-slate-300 px-3 py-1.5 text-center">{dwg.openComments}</td>
                                    <td className="border border-slate-300 px-3 py-1.5 text-center">{dwg.totalComments}</td>
                                    <td className="border border-slate-300 px-3 py-1.5 text-center align-middle">
                                        {dwg.isApproved ? (
                                            <div className="flex justify-center">
                                                <Check size={14} className="text-emerald-600 border border-emerald-600 rounded-sm" strokeWidth={3} />
                                            </div>
                                        ) : null}
                                    </td>
                                </tr>
                            ))
                        )}
                    </tbody>
                </table>

                {builderReplyRows.length > 0 && (
                    <div data-testid="pdf-builder-replies" className="mt-6">
                        <h3 className="text-xs font-black uppercase text-slate-700 tracking-widest mb-2">Builder Replies Imported ({builderReplyRows.length})</h3>
                        <table className="w-full text-left border-collapse border border-slate-300">
                            <thead className="bg-slate-100">
                                <tr>
                                    <th className="border border-slate-300 px-3 py-2 text-[10px] font-black uppercase text-slate-600 tracking-wider">Date / Time</th>
                                    <th className="border border-slate-300 px-3 py-2 text-[10px] font-black uppercase text-slate-600 tracking-wider">ID</th>
                                    <th className="border border-slate-300 px-3 py-2 text-[10px] font-black uppercase text-slate-600 tracking-wider">Drawing No.</th>
                                    <th className="border border-slate-300 px-3 py-2 text-[10px] font-black uppercase text-slate-600 tracking-wider">Title</th>
                                    <th className="border border-slate-300 px-3 py-2 text-[10px] font-black uppercase text-slate-600 tracking-wider">Detail</th>
                                </tr>
                            </thead>
                            <tbody>
                                {builderReplyRows.map((row, idx) => (
                                    <tr key={idx} className="text-[10px] font-medium text-slate-800">
                                        <td className="border border-slate-300 px-3 py-1.5 whitespace-nowrap">{row.date} {row.time.substring(0, 5)}</td>
                                        <td className="border border-slate-300 px-3 py-1.5 font-bold uppercase">{row.customId}</td>
                                        <td className="border border-slate-300 px-3 py-1.5">{row.drawingNo}</td>
                                        <td className="border border-slate-300 px-3 py-1.5 leading-snug">{row.drawingTitle}</td>
                                        <td className="border border-slate-300 px-3 py-1.5 leading-snug">{row.detail}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                )}

                {/* 页脚备注区 */}
                <div className="mt-4 text-left text-[8px] font-bold text-slate-400 tracking-widest uppercase">
                    Generated by Plan Approval Platform - {format(new Date(), 'yyyy-MM-dd HH:mm:ss')}
                </div>
            </div>
        </div>
    );
};
