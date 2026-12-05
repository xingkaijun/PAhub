export type DrawingStatus = 'Pending' | 'Reviewing' | 'Waiting Reply' | 'Approved';

export interface DemoRemark {
  id: string;
  content: string;
  createdAt: string;
  resolved?: boolean;
}

export interface DemoHistoryItem {
  id: string;
  content: string;
  createdAt: string;
}

export interface DemoDrawing {
  id: string;
  customId: string;
  drawingNo: string;
  title: string;
  discipline: string;
  assignees: string[];
  status: DrawingStatus;
  currentRound: string;
  version: string;
  manualCommentsCount: number;
  manualOpenCommentsCount: number;
  reviewDeadline?: string;
  checked?: boolean;
  checkedSynced?: boolean;
  hasPcf?: boolean;
  pcfOnline?: number;
  remarks: DemoRemark[];
  statusHistory: DemoHistoryItem[];
  trackerDoneBy?: Record<string, boolean>;
}

export interface DemoProject {
  id: string;
  code: string;
  name: string;
  shipyard: string;
  vesselType: string;
  roundACycle: number;
  otherRoundsCycle: number;
  drawings: DemoDrawing[];
  defaultTeam: Record<string, string[]>;
}

export interface BuilderReplyCandidate {
  id: string;
  fileName: string;
  drawingId: string;
  customId: string;
  drawingNo: string;
  title: string;
  round: string;
  totalComments: number;
  remainingOpen: number;
  replySummary: string;
}

export const DISCIPLINES = [
  'Hull & Structure',
  'Piping',
  'Outfitting',
  'Machinery',
  'Electrical',
  'HVAC',
  'Coating',
  'Safety & Lifesaving',
] as const;

export const REVIEWERS = [
  'Zhang Wei',
  'Li Na',
  'Wang Qiang',
  'Chen Jing',
  'Liu Yang',
  'Sun Hao',
  'Zhou Bin',
  'Ma Lin',
  'He Ping',
  'Deng Yu',
] as const;

export const DEFAULT_TEAM_MAP: Record<string, string[]> = {
  'Hull & Structure': ['Zhang Wei', 'Li Na'],
  Piping: ['Wang Qiang', 'Chen Jing'],
  Outfitting: ['Liu Yang'],
  Machinery: ['Sun Hao'],
  Electrical: ['Zhou Bin'],
  HVAC: ['Ma Lin'],
  Coating: ['He Ping'],
  'Safety & Lifesaving': ['Deng Yu'],
};

function daysFromNowIso(dayOffset: number, hour = 10): string {
  const d = new Date();
  d.setHours(hour, 15, 0, 0);
  d.setDate(d.getDate() + dayOffset);
  return d.toISOString();
}

function makeHistory(entries: Array<{ offsetDays: number; text: string }>): DemoHistoryItem[] {
  return entries.map((entry, idx) => ({
    id: `hist-${idx}-${Math.abs(entry.offsetDays)}`,
    content: entry.text,
    createdAt: daysFromNowIso(entry.offsetDays, 9 + (idx % 6)),
  }));
}

interface SeedSpec {
  customId: string;
  drawingNo: string;
  title: string;
  discipline: (typeof DISCIPLINES)[number];
  status: DrawingStatus;
  round: string;
  version: string;
  assignees: string[];
  totalCmt: number;
  openCmt: number;
  deadlineOffset?: number;
  lastChangeOffset?: number;
  checked?: boolean;
  checkedSynced?: boolean;
  hasPcf?: boolean;
  pcfOnline?: number;
  ready?: boolean;
  remarks?: Array<{ text: string; offsetDays: number; resolved?: boolean }>;
  historyNote?: string;
}

function buildDrawing(prefix: string, spec: SeedSpec): DemoDrawing {
  const id = `${prefix}-${spec.customId}`;
  const lastOffset = spec.lastChangeOffset ?? (spec.status === 'Pending' ? -12 : -4);
  const trackerDoneBy: Record<string, boolean> = {};
  if (spec.ready) {
    spec.assignees.forEach((person) => {
      trackerDoneBy[person] = true;
    });
  } else if (spec.assignees.length > 1 && spec.status === 'Reviewing') {
    trackerDoneBy[spec.assignees[0]] = true;
  }

  const statusHistory =
    spec.status === 'Pending'
      ? makeHistory([{ offsetDays: lastOffset, text: 'Registered in Drawing Inventory (Pending)' }])
      : makeHistory([
          { offsetDays: lastOffset - 10, text: 'Status: Pending -> Reviewing (Round A)' },
          ...(spec.round !== 'A'
            ? [
                { offsetDays: lastOffset - 5, text: 'Status: Reviewing -> Waiting Reply (Round A)' },
                { offsetDays: lastOffset, text: `Status: Waiting Reply -> ${spec.status} (Round ${spec.round})` },
              ]
            : [{ offsetDays: lastOffset, text: `Status: Pending -> ${spec.status} (Round ${spec.round})` }]),
          ...(spec.historyNote ? [{ offsetDays: lastOffset, text: spec.historyNote }] : []),
        ]);

  return {
    id,
    customId: spec.customId,
    drawingNo: spec.drawingNo,
    title: spec.title,
    discipline: spec.discipline,
    assignees: spec.assignees,
    status: spec.status,
    currentRound: spec.round,
    version: spec.version,
    manualCommentsCount: spec.totalCmt,
    manualOpenCommentsCount: spec.openCmt,
    reviewDeadline: spec.deadlineOffset !== undefined ? daysFromNowIso(spec.deadlineOffset, 18) : undefined,
    checked: spec.checked ?? false,
    checkedSynced: spec.checkedSynced ?? false,
    hasPcf: spec.hasPcf ?? false,
    pcfOnline: spec.pcfOnline,
    trackerDoneBy,
    remarks: (spec.remarks || []).map((r, idx) => ({
      id: `${id}-rem-${idx}`,
      content: r.text,
      createdAt: daysFromNowIso(r.offsetDays, 14),
      resolved: r.resolved,
    })),
    statusHistory,
  };
}

const H2684_SPECS: SeedSpec[] = [
  {
    customId: '001',
    drawingNo: 'PG-H2684-H-001',
    title: 'General Arrangement (99,000 m³ VLEC)',
    discipline: 'Hull & Structure',
    status: 'Reviewing',
    round: 'B',
    version: '2',
    assignees: ['Zhang Wei', 'Li Na'],
    totalCmt: 18,
    openCmt: 4,
    deadlineOffset: -3,
    lastChangeOffset: -16,
    hasPcf: true,
    pcfOnline: 2,
    remarks: [
      { text: '#urgent Class comment on frame 45 web thickness pending structural verification', offsetDays: -2 },
      { text: 'Checked against Type-B tank clearance table', offsetDays: -5, resolved: true },
    ],
  },
  {
    customId: '002',
    drawingNo: 'PG-H2684-H-014',
    title: 'Midship Section & Cargo Hold Scantlings',
    discipline: 'Hull & Structure',
    status: 'Reviewing',
    round: 'A',
    version: '1',
    assignees: ['Zhang Wei'],
    totalCmt: 12,
    openCmt: 3,
    deadlineOffset: 2,
    lastChangeOffset: -5,
    hasPcf: true,
    ready: true,
    remarks: [{ text: '#class Confirm AH36 weld detail at hopper knuckle', offsetDays: -1 }],
  },
  {
    customId: '003',
    drawingNo: 'PG-H2684-H-029',
    title: 'Fore Peak & Collision Bulkhead Arrangement',
    discipline: 'Hull & Structure',
    status: 'Approved',
    round: 'C',
    version: '3',
    assignees: ['Li Na'],
    totalCmt: 9,
    openCmt: 0,
    checked: true,
    checkedSynced: true,
    hasPcf: true,
    lastChangeOffset: -3,
  },
  {
    customId: '004',
    drawingNo: 'PG-H2684-H-057',
    title: 'Engine Room Double Bottom & Tank Top Structure',
    discipline: 'Hull & Structure',
    status: 'Waiting Reply',
    round: 'B',
    version: '2',
    assignees: ['Zhang Wei', 'Li Na'],
    totalCmt: 14,
    openCmt: 6,
    lastChangeOffset: -15,
    hasPcf: true,
    remarks: [{ text: '#hold Awaiting yard FEA recalculation report', offsetDays: -6 }],
  },
  {
    customId: '005',
    drawingNo: 'PG-H2684-P-008',
    title: 'Cargo Manifold & Ethane Loading Piping Diagram',
    discipline: 'Piping',
    status: 'Reviewing',
    round: 'B',
    version: '2',
    assignees: ['Wang Qiang', 'Chen Jing'],
    totalCmt: 21,
    openCmt: 5,
    deadlineOffset: -2,
    lastChangeOffset: -14,
    hasPcf: true,
    pcfOnline: 1,
    remarks: [{ text: '#urgent Pipe-to-cable-tray clearance < 100 mm near frame 82', offsetDays: -1 }],
  },
  {
    customId: '006',
    drawingNo: 'PG-H2684-P-026',
    title: 'Ballast & Bilge Piping System Isometric',
    discipline: 'Piping',
    status: 'Waiting Reply',
    round: 'A',
    version: '1',
    assignees: ['Wang Qiang'],
    totalCmt: 11,
    openCmt: 4,
    lastChangeOffset: -9,
    hasPcf: true,
  },
  {
    customId: '007',
    drawingNo: 'PG-H2684-P-058',
    title: 'High-Pressure Fuel Gas Supply Piping Layout',
    discipline: 'Piping',
    status: 'Reviewing',
    round: 'A',
    version: '1',
    assignees: ['Chen Jing'],
    totalCmt: 7,
    openCmt: 2,
    deadlineOffset: 1,
    lastChangeOffset: -4,
    hasPcf: true,
    ready: true,
  },
  {
    customId: '008',
    drawingNo: 'PG-H2684-P-071',
    title: 'Sea Chest & Main Cooling Water Pipe Schedule',
    discipline: 'Piping',
    status: 'Approved',
    round: 'B',
    version: '2',
    assignees: ['Wang Qiang'],
    totalCmt: 8,
    openCmt: 0,
    checked: true,
    checkedSynced: true,
    lastChangeOffset: -6,
  },
  {
    customId: '009',
    drawingNo: 'PG-H2684-O-019',
    title: 'Accommodation Deckhouse Layout & Escape Routes',
    discipline: 'Outfitting',
    status: 'Reviewing',
    round: 'A',
    version: '1',
    assignees: ['Liu Yang'],
    totalCmt: 10,
    openCmt: 3,
    deadlineOffset: 3,
    lastChangeOffset: -2,
    hasPcf: true,
    remarks: [{ text: 'Verify 700 mm clear width at stairway landing', offsetDays: -2 }],
  },
  {
    customId: '010',
    drawingNo: 'PG-H2684-O-035',
    title: 'Mooring Winch & Fairlead Deck Arrangement',
    discipline: 'Outfitting',
    status: 'Waiting Reply',
    round: 'B',
    version: '2',
    assignees: ['Liu Yang'],
    totalCmt: 6,
    openCmt: 2,
    lastChangeOffset: -11,
    checked: true,
    checkedSynced: false,
  },
  {
    customId: '011',
    drawingNo: 'PG-H2684-O-044',
    title: 'Weather-tight Doors & Hatch Cover Cleat Schedule',
    discipline: 'Outfitting',
    status: 'Pending',
    round: '0',
    version: '0',
    assignees: [],
    totalCmt: 0,
    openCmt: 0,
    lastChangeOffset: -18,
  },
  {
    customId: '012',
    drawingNo: 'PG-H2684-M-020',
    title: 'Main Engine Room Machinery Arrangement',
    discipline: 'Machinery',
    status: 'Reviewing',
    round: 'B',
    version: '2',
    assignees: ['Sun Hao', 'Wang Qiang'],
    totalCmt: 19,
    openCmt: 7,
    deadlineOffset: -1,
    lastChangeOffset: -13,
    hasPcf: true,
    remarks: [{ text: '#hold Vibration calculation sheet not attached in Rev 2', offsetDays: -3 }],
  },
  {
    customId: '013',
    drawingNo: 'PG-H2684-M-060',
    title: 'Reliquefaction Plant & Compressor Room Layout',
    discipline: 'Machinery',
    status: 'Reviewing',
    round: 'A',
    version: '1',
    assignees: ['Sun Hao'],
    totalCmt: 15,
    openCmt: 5,
    deadlineOffset: 6,
    lastChangeOffset: -3,
    hasPcf: true,
    ready: true,
  },
  {
    customId: '014',
    drawingNo: 'PG-H2684-M-084',
    title: 'Stern Tube Shafting & Steering Gear Foundation',
    discipline: 'Machinery',
    status: 'Approved',
    round: 'C',
    version: '3',
    assignees: ['Sun Hao'],
    totalCmt: 13,
    openCmt: 0,
    checked: true,
    checkedSynced: true,
    hasPcf: true,
    lastChangeOffset: -4,
  },
  {
    customId: '015',
    drawingNo: 'PG-H2684-E-012',
    title: 'Main Switchboard & Shore Power Single-Line Diagram',
    discipline: 'Electrical',
    status: 'Reviewing',
    round: 'B',
    version: '2',
    assignees: ['Zhou Bin'],
    totalCmt: 16,
    openCmt: 4,
    deadlineOffset: 2,
    lastChangeOffset: -5,
    hasPcf: true,
    checked: true,
    checkedSynced: false,
  },
  {
    customId: '016',
    drawingNo: 'PG-H2684-E-031',
    title: 'Hazardous Zone Cable Tray & Gland Schedule',
    discipline: 'Electrical',
    status: 'Waiting Reply',
    round: 'A',
    version: '1',
    assignees: ['Zhou Bin'],
    totalCmt: 11,
    openCmt: 3,
    lastChangeOffset: -14,
    hasPcf: true,
    remarks: [{ text: '#urgent Ex-d gland IP rating mismatch at compressor room bulkhead', offsetDays: -4 }],
  },
  {
    customId: '017',
    drawingNo: 'PG-H2684-E-049',
    title: 'Navigation Bridge Console & Radar Mast Layout',
    discipline: 'Electrical',
    status: 'Pending',
    round: '0',
    version: '0',
    assignees: ['Zhou Bin'],
    totalCmt: 0,
    openCmt: 0,
    lastChangeOffset: -9,
  },
  {
    customId: '018',
    drawingNo: 'PG-H2684-V-022',
    title: 'Accommodation HVAC Ductwork & Fire Damper Plan',
    discipline: 'HVAC',
    status: 'Reviewing',
    round: 'A',
    version: '1',
    assignees: ['Ma Lin'],
    totalCmt: 9,
    openCmt: 2,
    deadlineOffset: 8,
    lastChangeOffset: -1,
    hasPcf: true,
    ready: true,
  },
  {
    customId: '019',
    drawingNo: 'PG-H2684-V-030',
    title: 'Emergency Generator Room Ventilation Calculation',
    discipline: 'HVAC',
    status: 'Waiting Reply',
    round: 'B',
    version: '2',
    assignees: ['Ma Lin'],
    totalCmt: 7,
    openCmt: 2,
    lastChangeOffset: -6,
  },
  {
    customId: '020',
    drawingNo: 'PG-H2684-V-046',
    title: 'Engine Control Room Air Handling Unit Layout',
    discipline: 'HVAC',
    status: 'Approved',
    round: 'B',
    version: '2',
    assignees: ['Ma Lin'],
    totalCmt: 5,
    openCmt: 0,
    checked: true,
    checkedSynced: true,
    lastChangeOffset: -10,
  },
  {
    customId: '021',
    drawingNo: 'PG-H2684-C-005',
    title: 'PSPC Ballast Tank Coating Specification',
    discipline: 'Coating',
    status: 'Reviewing',
    round: 'A',
    version: '1',
    assignees: ['He Ping'],
    totalCmt: 6,
    openCmt: 1,
    deadlineOffset: 10,
    lastChangeOffset: -2,
    remarks: [{ text: 'Confirm stripe coat sequence prior to full epoxy pass', offsetDays: -1 }],
  },
  {
    customId: '022',
    drawingNo: 'PG-H2684-C-017',
    title: 'Underwater Hull Antifouling & ICCP Anode Plan',
    discipline: 'Coating',
    status: 'Pending',
    round: '0',
    version: '0',
    assignees: [],
    totalCmt: 0,
    openCmt: 0,
    lastChangeOffset: -20,
  },
  {
    customId: '023',
    drawingNo: 'PG-H2684-S-016',
    title: 'Life Saving Appliances & Free-Fall Lifeboat Plan',
    discipline: 'Safety & Lifesaving',
    status: 'Reviewing',
    round: 'B',
    version: '2',
    assignees: ['Deng Yu', 'Liu Yang'],
    totalCmt: 12,
    openCmt: 3,
    deadlineOffset: -4,
    lastChangeOffset: -12,
    hasPcf: true,
    pcfOnline: 1,
    remarks: [{ text: '#urgent SOLAS launching visibility blocked by aft radar pedestal', offsetDays: -2 }],
  },
  {
    customId: '024',
    drawingNo: 'PG-H2684-S-024',
    title: 'Fire Main & Water Spray Deluge System Diagram',
    discipline: 'Safety & Lifesaving',
    status: 'Waiting Reply',
    round: 'A',
    version: '1',
    assignees: ['Deng Yu'],
    totalCmt: 10,
    openCmt: 4,
    lastChangeOffset: -7,
    hasPcf: true,
  },
  {
    customId: '025',
    drawingNo: 'PG-H2684-S-032',
    title: 'Gas Detection & ESD Shutdown Matrix',
    discipline: 'Safety & Lifesaving',
    status: 'Approved',
    round: 'C',
    version: '3',
    assignees: ['Deng Yu', 'Zhou Bin'],
    totalCmt: 17,
    openCmt: 0,
    checked: true,
    checkedSynced: true,
    hasPcf: true,
    lastChangeOffset: -1,
  },
  {
    customId: '026',
    drawingNo: 'PG-H2684-H-088',
    title: 'Type-B Cargo Tank Saddle & Anti-Floating Chock',
    discipline: 'Hull & Structure',
    status: 'Reviewing',
    round: 'A',
    version: '1',
    assignees: ['Zhang Wei'],
    totalCmt: 8,
    openCmt: 2,
    deadlineOffset: 5,
    lastChangeOffset: -4,
  },
  {
    customId: '027',
    drawingNo: 'PG-H2684-P-095',
    title: 'Inert Gas & Nitrogen Generator Distribution Piping',
    discipline: 'Piping',
    status: 'Pending',
    round: '0',
    version: '0',
    assignees: ['Chen Jing'],
    totalCmt: 0,
    openCmt: 0,
    lastChangeOffset: -15,
  },
  {
    customId: '028',
    drawingNo: 'PG-H2684-E-064',
    title: 'Emergency Lighting & Fire Alarm Loop Schematic',
    discipline: 'Electrical',
    status: 'Approved',
    round: 'B',
    version: '2',
    assignees: ['Zhou Bin'],
    totalCmt: 6,
    openCmt: 0,
    checked: true,
    checkedSynced: false,
    lastChangeOffset: -5,
  },
];

const H3102_SPECS: SeedSpec[] = [
  {
    customId: '101',
    drawingNo: 'PG-H3102-H-001',
    title: 'General Arrangement (174,000 m³ LNGC)',
    discipline: 'Hull & Structure',
    status: 'Reviewing',
    round: 'A',
    version: '1',
    assignees: ['Zhang Wei', 'Li Na'],
    totalCmt: 14,
    openCmt: 4,
    deadlineOffset: 1,
    lastChangeOffset: -3,
    hasPcf: true,
    ready: true,
  },
  {
    customId: '102',
    drawingNo: 'PG-H3102-H-018',
    title: 'Membrane Tank Pump Tower Support Structure',
    discipline: 'Hull & Structure',
    status: 'Waiting Reply',
    round: 'B',
    version: '2',
    assignees: ['Zhang Wei'],
    totalCmt: 11,
    openCmt: 5,
    lastChangeOffset: -15,
    hasPcf: true,
  },
  {
    customId: '103',
    drawingNo: 'PG-H3102-P-011',
    title: 'LNG Cryogenic Header & Spray Cooling Piping',
    discipline: 'Piping',
    status: 'Reviewing',
    round: 'A',
    version: '1',
    assignees: ['Wang Qiang'],
    totalCmt: 16,
    openCmt: 6,
    deadlineOffset: -2,
    lastChangeOffset: -12,
    hasPcf: true,
    remarks: [{ text: '#urgent Cryogenic bellows expansion allowance check', offsetDays: -1 }],
  },
  {
    customId: '104',
    drawingNo: 'PG-H3102-M-009',
    title: 'Dual-Fuel X-DF Main Engine Foundation & Auxiliaries',
    discipline: 'Machinery',
    status: 'Approved',
    round: 'C',
    version: '3',
    assignees: ['Sun Hao'],
    totalCmt: 12,
    openCmt: 0,
    checked: true,
    checkedSynced: true,
    lastChangeOffset: -2,
  },
  {
    customId: '105',
    drawingNo: 'PG-H3102-E-022',
    title: 'Shaft Generator & Propulsion Drive Cabinet Layout',
    discipline: 'Electrical',
    status: 'Reviewing',
    round: 'A',
    version: '1',
    assignees: ['Zhou Bin'],
    totalCmt: 9,
    openCmt: 2,
    deadlineOffset: 7,
    lastChangeOffset: -4,
  },
  {
    customId: '106',
    drawingNo: 'PG-H3102-S-007',
    title: 'Dry Powder & CO2 Fixed Firefighting Layout',
    discipline: 'Safety & Lifesaving',
    status: 'Pending',
    round: '0',
    version: '0',
    assignees: [],
    totalCmt: 0,
    openCmt: 0,
    lastChangeOffset: -10,
  },
  {
    customId: '107',
    drawingNo: 'PG-H3102-V-015',
    title: 'Gas Valve Unit (GVU) Room Double-Wall Ventilation',
    discipline: 'HVAC',
    status: 'Waiting Reply',
    round: 'A',
    version: '1',
    assignees: ['Ma Lin'],
    totalCmt: 8,
    openCmt: 3,
    lastChangeOffset: -6,
  },
  {
    customId: '108',
    drawingNo: 'PG-H3102-C-003',
    title: 'Cofferdam & Void Space Coating Standard',
    discipline: 'Coating',
    status: 'Approved',
    round: 'B',
    version: '2',
    assignees: ['He Ping'],
    totalCmt: 4,
    openCmt: 0,
    checked: true,
    checkedSynced: false,
    lastChangeOffset: -5,
  },
];

export const INITIAL_PROJECTS: DemoProject[] = [
  {
    id: 'proj-vlec-h2684',
    code: 'H2684',
    name: 'PG-VLEC-H2684',
    shipyard: 'Jiangnan Shipyard',
    vesselType: '99,000 m³ VLEC',
    roundACycle: 14,
    otherRoundsCycle: 10,
    drawings: H2684_SPECS.map((s) => buildDrawing('h2684', s)),
    defaultTeam: { ...DEFAULT_TEAM_MAP },
  },
  {
    id: 'proj-lngc-h3102',
    code: 'H3102',
    name: 'PG-LNGC-H3102',
    shipyard: 'Hudong-Zhonghua',
    vesselType: '174,000 m³ LNG Carrier',
    roundACycle: 14,
    otherRoundsCycle: 10,
    drawings: H3102_SPECS.map((s) => buildDrawing('h3102', s)),
    defaultTeam: { ...DEFAULT_TEAM_MAP },
  },
];

export const BUILDER_REPLY_CANDIDATES: BuilderReplyCandidate[] = [
  {
    id: 'reply-004',
    fileName: 'PG-H2684-H-057_B_PCF_YardReply.html',
    drawingId: 'h2684-004',
    customId: '004',
    drawingNo: 'PG-H2684-H-057',
    title: 'Engine Room Double Bottom & Tank Top Structure',
    round: 'C',
    totalComments: 14,
    remainingOpen: 2,
    replySummary: 'Yard uploaded updated FEA calculation & resolved 4 structural comments.',
  },
  {
    id: 'reply-006',
    fileName: 'PG-H2684-P-026_A_PCF_YardReply.html',
    drawingId: 'h2684-006',
    customId: '006',
    drawingNo: 'PG-H2684-P-026',
    title: 'Ballast & Bilge Piping System Isometric',
    round: 'B',
    totalComments: 11,
    remainingOpen: 1,
    replySummary: 'Valve numbering harmonized with approved valve list; 3 comments closed.',
  },
  {
    id: 'reply-016',
    fileName: 'PG-H2684-E-031_A_PCF_YardReply.html',
    drawingId: 'h2684-016',
    customId: '016',
    drawingNo: 'PG-H2684-E-031',
    title: 'Hazardous Zone Cable Tray & Gland Schedule',
    round: 'B',
    totalComments: 11,
    remainingOpen: 0,
    replySummary: 'All compressor bulkhead cable glands updated to Ex-d IP67 certified units.',
  },
];
