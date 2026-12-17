// ============================================================
// G-CODE CONVERSION LIBRARY
// gcode-rules.js — all shortcuts, NL rules, G/M codes, and
// converter logic. Exposes window.GcodeConverter.
// To add a new phrase: add an entry to SHORTCUTS or NL_RULES,
// then add a matching entry in NL_SUGGESTIONS for autocomplete.
// ============================================================
(function () {

  // ----------------------------------------------------------
  // NUMBER / COORD FORMATTING
  // ----------------------------------------------------------

  function fmtNum(numStr) {
    const n = parseFloat(numStr);
    if (isNaN(n)) return numStr;
    if (!isFinite(n) || Math.abs(n) >= 1e21) return numStr;   // too big to format: keep exactly what was typed (never 1e+21 notation)
    if (Number.isInteger(n)) return n + '.';
    let s = Math.abs(n) < 1e-6 ? n.toFixed(12) : n.toString();   // (toString would give 1e-7 notation)
    if (/^-?0\.0*$/.test(s)) return '0.';
    s = s.replace(/(\.\d*[1-9])0+$/, '$1');
    if (s.endsWith('.')) return s;
    // Strip leading zero: 0.5 → .5, -0.5 → -.5
    s = s.replace(/^(-?)0\./, '$1.');
    return s;
  }

  function formatCoords(str) {
    return str.replace(/([XYZABCIJKRQPUVW])(-?\d+\.?\d*)/gi,
      (_, axis, val) => axis.toUpperCase() + fmtNum(val));
  }

  function parseCoords(str) {
    return formatCoords(str.trim().toUpperCase().replace(/\s+/g, ' ').replace(/([\d.])([A-Z])/g, '$1 $2'));
  }

  function applyUnitFormat(str, currentUnits) {
    if (!currentUnits) return str;
    return formatCoords(str);
  }

  // ----------------------------------------------------------
  // MACHINE MODE  (mill or lathe, never both; multiaxis only exists in mill mode and is off by default)
  // Every shortcut, phrase, suggestion and code below carries a machine tag (m: 'mill' | 'lathe' | 'both'; multi: true = needs
  // multiaxis). Only the ones that belong to the chosen machine are recognized, suggested and listed. Axis letters are limited
  // the same way: a mill knows X Y Z (and A B C with multiaxis), a lathe knows X Z U W.
  // ----------------------------------------------------------

  const MACHINE = { type: 'mill', multi: false };
  const AXIS_WORDS = 'XYZABCUVWIJK';
  function allowedAxisLetters() {
    if (MACHINE.type === 'lathe') return 'XZUWIK';
    return 'XYZIJK' + (MACHINE.multi ? 'ABC' : '');
  }
  function setMachine(type, multi) {
    MACHINE.type = type === 'lathe' ? 'lathe' : 'mill';
    MACHINE.multi = MACHINE.type === 'mill' && !!multi;
    return getMachine();
  }
  function getMachine() { return { type: MACHINE.type, multi: MACHINE.multi }; }
  const isActive = (x) => (x.m === undefined || x.m === 'both' || x.m === MACHINE.type) && (!x.multi || (MACHINE.type === 'mill' && MACHINE.multi));
  /* the converted text may only use axis letters the chosen machine has (so "rapid to X1 Y2" is not a lathe phrase) */
  function lettersOk(out) {
    const allowed = allowedAxisLetters(), code = String(out).replace(/\([^)]*\)/g, ' ');
    const re = /(?:^|[\s;])([A-Z])(?=-?[\d.])/g; let m;
    while ((m = re.exec(code))) { if (AXIS_WORDS.includes(m[1]) && !allowed.includes(m[1])) return false; }
    return true;
  }

  /* A phrase is only converted when the G-code it would give is sane: a feed above zero, a tool, spindle speed, offset or axis value in
     range, and no axis twice in one block. Otherwise the line is left exactly as typed (so "feed to X1 at 0", "spindle on 99999999999" and
     "boring at X0x10" are not turned into bad G-code). */
  function outputOk(out) {
    for (const raw of String(out).split('\n')) {
      const line = raw.replace(/\([^)]*\)/g, ' '), seen = {}, re = /(?:^|[\s;])([A-Z])(-?(?:\d+\.?\d*|\.\d+))(?=$|[\s;])/g; let m;
      while ((m = re.exec(line))) {
        const L = m[1], v = parseFloat(m[2]); if (!Number.isFinite(v)) return false;
        if (L === 'F' && !(v > 0 && v <= 100000)) return false;
        if (L === 'S' && !(v >= 0 && v <= 60000)) return false;
        if (L === 'T' && !(Number.isInteger(v) && v >= 0 && v <= (MACHINE.type === 'lathe' ? 9999 : 99))) return false;
        if ((L === 'H' || (L === 'D' && MACHINE.type !== 'lathe')) && !(Number.isInteger(v) && v >= 0 && v <= 999)) return false;   // (a lathe D is a depth of cut, not an offset number)
        if ('XYZABCUVWIJKRQP'.includes(L) && Math.abs(v) > 1e5) return false;
        if ('XYZABCUVWIJK'.includes(L)) { if (seen[L]) return false; seen[L] = 1; }
      }
    }
    return true;
  }

  // ----------------------------------------------------------
  // UNIT DETECTION
  // ----------------------------------------------------------

  function detectUnits(text) {
    let u = null;
    for (const line of text.split('\n')) {
      const t = line.replace(/\(.*?\)/g, '').toUpperCase();
      // (G20 / G21 can be written with no space around them, like G20G90, X1G21 or G90G21, so a plain word boundary is not enough:
      //  read every G word, skip one glued to a letter (that is not a G word), and look at its number)
      const re = /G(\d+(?:\.\d+)?)/g; let m;
      while ((m = re.exec(t))) { if (m.index > 0 && /[A-Z]/.test(t[m.index - 1])) continue; const v = parseFloat(m[1]); if (v === 20) u = 'inch'; else if (v === 21) u = 'metric'; }
    }
    return u;
  }

  // ----------------------------------------------------------
  // LAST MOTION MODAL TRACKING
  // ----------------------------------------------------------

  function getLastMotionModal(textBefore) {
    const lines = textBefore.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line || line.startsWith('(')) continue;
      const match = line.match(/\bG(?:0?0|0?1|0?2|0?3)\b/);
      if (match) {
        const code = match[0].toUpperCase();
        if (code === 'G0') return 'G00';
        if (code === 'G1') return 'G01';
        if (code === 'G2') return 'G02';
        if (code === 'G3') return 'G03';
        return code;
      }
    }
    return null;
  }

  // ----------------------------------------------------------
  // SHORTCUTS  (exact-phrase matches, no placeholders)
  // ----------------------------------------------------------

  const SHORTCUTS = [
    { name: 'safety line', pattern: /^(?:safety\s+line(?:\s+for\s+mill)?|mill\s+safety|safe\s+start|init\s+line)$/i,
      desc: 'Mill safety line', convert: () => 'G00 G17 G40 G49 G80 G90' },
    { name: 'safety line inch', pattern: /^(?:safety\s+line\s+inch|inch\s+safety|safe\s+start\s+inch)$/i,
      desc: 'Safety line (inch)', convert: () => 'G00 G17 G20 G40 G49 G80 G90' },
    { name: 'safety line metric', pattern: /^(?:safety\s+line\s+metric|metric\s+safety|safe\s+start\s+metric)$/i,
      desc: 'Safety line (metric)', convert: () => 'G00 G17 G21 G40 G49 G80 G90' },
    { name: 'program header', pattern: /^(?:program\s+header|new\s+program|start\s+program)$/i,
      desc: 'New program header block',
      convert: () => `%\nO0001 (PART NAME)\n(DATE: ${new Date().toLocaleDateString()})\n(PROGRAMMER: )\n(MATERIAL: )\n(MACHINE: ${MACHINE.type === 'lathe' ? 'ST-20' : 'VF-2'})` },
    { name: 'home z', pattern: /^(?:home\s+z|z\s+home|retract\s+z)$/i,
      desc: 'Home Z (G28)', convert: () => 'G28 G91 Z0.\nG90' },
    { name: 'home all', pattern: /^(?:home\s+all|home\s+xy|home\s+xyz|return\s+home|go\s+home)$/i,
      desc: 'Home Z then XY', convert: () => 'G28 G91 Z0.\nG28 X0. Y0.\nG90' },
    { name: 'tool change block', pattern: /^(?:tool\s+change\s+block|tc\s+block)$/i,
      desc: 'Full tool change sequence',
      convert: () => 'M05\nM09\nG28 G91 Z0.\nG90\nT__ M06\nG43 H__ S____ M03\nG54\nM08' },
    { name: 'spindle start block', pattern: /^(?:spindle\s+start\s+block|start\s+cut|begin\s+cut)$/i,
      desc: 'Spindle + coolant start', convert: () => 'S____ M03\nG54\nM08' },
    { name: 'end block', pattern: /^(?:end\s+block|program\s+end\s+block|safe\s+end)$/i,
      desc: 'Safe end-of-program block',
      convert: () => 'M05\nM09\nG28 G91 Z0.\nG28 X0. Y0.\nG90\nM30\n%' },
    { name: 'css block', pattern: /^(?:css\s+block|constant\s+surface\s+speed\s+block|surface\s+speed\s+block)$/i,
      desc: 'CSS block with RPM clamp (G50 first, then G96)', convert: () => 'G50 S____\nG96 S___ M03' },
    { name: 'css off block', pattern: /^(?:css\s+off\s+block|end\s+css\s+block|rpm\s+mode\s+block)$/i,
      desc: 'Cancel CSS back to RPM', convert: () => 'G97 S____ M03' },
    { name: 'drill block', pattern: /^(?:drill\s+block|drilling\s+block)$/i,
      desc: 'G81 drill cycle template', convert: () => 'G81 G99 X__. Y__. Z-__. R__. F__.\nG80' },
    { name: 'peck block', pattern: /^(?:peck\s+(?:drill\s+)?block|peck\s+drilling\s+block)$/i,
      desc: 'G83 peck drill template', convert: () => 'G83 G99 X__. Y__. Z-__. Q__. R__. F__.\nG80' },
    { name: 'tap block', pattern: /^(?:tap\s+block|tapping\s+block|rigid\s+tap\s+block)$/i,
      desc: 'G84 rigid tap template (Haas G84 taps rigidly, no M29 needed)', convert: () => 'S____ M03\nG84 G99 X__. Y__. Z-__. R__. F__.\nG80' },
    { name: 'bore block', pattern: /^(?:bore\s+block|boring\s+block)$/i,
      desc: 'G85 boring cycle template', convert: () => 'G85 G99 X__. Y__. Z-__. R__. F__.\nG80' },
    { name: 'chip break block', pattern: /^(?:chip\s+break\s+block)$/i,
      desc: 'G73 chip break cycle template', convert: () => 'G73 G99 X__. Y__. Z-__. Q__. R__. F__.\nG80' },
    { name: 'fine bore block', pattern: /^(?:fine\s+bore\s+block)$/i,
      desc: 'G76 fine boring template', convert: () => 'G76 G99 X__. Y__. Z-__. R__. Q__. P__ F__.\nG80' },
    { name: 'part zero', pattern: /^(?:part\s+zero|go\s+to\s+zero|xyz\s+zero|move\s+to\s+zero)$/i,
      desc: 'Rapid to part zero in G54', convert: () => 'G90 G00 G54 X0. Y0.' },
    { name: 'clear z', pattern: /^(?:clear\s+z|z\s+clear|z\s+safe|safe\s+z)$/i,
      desc: 'G00 Z to safe height', convert: () => 'G90 G00 Z1.' },
    { name: 'wcs block', pattern: /^(?:wcs\s+block|work\s+coord\s+block|set\s+wcs)$/i,
      desc: 'G10 work coord set', convert: () => 'G10 L2 P1 X__. Y__. Z__.' },
    { name: 'sub block', pattern: /^(?:sub\s+block|subroutine\s+block|macro\s+block)$/i,
      desc: 'Subroutine template', convert: () => 'O____ (SUBROUTINE NAME)\n\nM99' },
    { name: 'optional stop', pattern: /^(?:op\s+stop|optional\s+stop)$/i,
      desc: 'Optional stop (M01)', convert: () => 'M01' },
    { name: 'program stop', pattern: /^(?:program\s+stop|hard\s+stop)$/i,
      desc: 'Program stop (M00)', convert: () => 'M00' },
    { name: 'mist on', pattern: /^(?:mist\s+on|mist\s+coolant\s+on)$/i,
      desc: 'Mist coolant on', convert: () => 'M07' },
    { name: 'tsc on', pattern: /^(?:tsc\s+on|through\s+spindle\s+coolant|high\s+pressure\s+coolant)$/i,
      desc: 'Through-spindle coolant', convert: () => 'M88' },
    { name: 'tsc off', pattern: /^(?:tsc\s+off)$/i,
      desc: 'TSC off', convert: () => 'M89' },
    { name: 'air blast on', pattern: /^(?:air\s+(?:blast\s+)?on)$/i,
      desc: 'Air blast on (mill M73 tool air blast, lathe M12 auto jet air blast)', convert: () => (MACHINE.type === 'lathe' ? 'M12' : 'M73') },
    { name: 'air blast off', pattern: /^(?:air\s+(?:blast\s+)?off)$/i,
      desc: 'Air blast off (mill M74, lathe M13)', convert: () => (MACHINE.type === 'lathe' ? 'M13' : 'M74') },
    { name: 'conveyor on', pattern: /^(?:conveyor\s+on|chip\s+conveyor\s+on)$/i,
      desc: 'Chip conveyor on (M31)', convert: () => 'M31' },
    { name: 'conveyor off', pattern: /^(?:conveyor\s+off|chip\s+conveyor\s+off)$/i,
      desc: 'Chip conveyor off (M33)', convert: () => 'M33' },
    { name: 'probe block', pattern: /^(?:probe\s+block|probe\s+wcs)$/i,
      desc: 'Renishaw probe stub',
      convert: () => '(PROBE - SET WCS)\nG65 P9810 Z__. F__.\nG65 P9811 X__. D__. Z__.' },
    { name: 'b axis index', pattern: /^(?:b\s+axis\s+index|index\s+b)$/i,
      desc: 'B-axis index stub', convert: () => 'G00 G90 B__.' },
    { name: 'max spindle speed', hidden: true, pattern: /^(?:max\s+spindle\s+speed)\s+(\d+)$/i,
      desc: 'Max spindle speed (G97 S... M03)', convert: m => `G97 S${m[1]} M03` },
    { name: 'spindle clamp', hidden: true, pattern: /^(?:spindle\s+(?:clamp|max|limit))\s+(\d+)$/i,
      desc: 'Max spindle clamp (G50)', convert: m => `G50 S${m[1]}` },
  ];

  // ----------------------------------------------------------
  // G-CODE & M-CODE REFERENCE TABLES
  // ----------------------------------------------------------

  // Every G and M code Haas lists for the Mill and the Lathe (names as on haascnc.com, checked against the Operator's Manual pages).
  // The mill list is the 3-axis list; G107, G141, G143, G234, G253-G255, G268, G269 and the axis brakes M10-M13 join it with Multiaxis on.
  const G_MILL = {
    'G00': 'Rapid Motion Positioning',
    'G01': 'Linear Interpolation Motion',
    'G02': 'Circular Interpolation Motion CW',
    'G03': 'Circular Interpolation Motion CCW',
    'G04': 'Dwell',
    'G09': 'Exact Stop',
    'G10': 'Set Offsets',
    'G12': 'Circular Pocket Milling CW',
    'G13': 'Circular Pocket Milling CCW',
    'G17': 'XY Plane Selection',
    'G18': 'XZ Plane Selection',
    'G19': 'YZ Plane Selection',
    'G20': 'Select Inches',
    'G21': 'Select Metric',
    'G28': 'Return To Machine Zero Point',
    'G29': 'Return From Reference Point',
    'G31': 'Feed Until Skip',
    'G35': 'Automatic Tool Diameter Measurement',
    'G36': 'Automatic Work Offset Measurement',
    'G37': 'Automatic Tool Offset Measurement',
    'G40': 'Cutter Compensation Cancel',
    'G41': '2D Cutter Compensation Left',
    'G42': '2D Cutter Compensation Right',
    'G43': 'Tool Length Compensation + (Add)',
    'G44': 'Tool Length Compensation - (Subtract)',
    'G47': 'Text Engraving',
    'G49': 'G43/G44/G143 Cancel',
    'G50': 'Cancel Scaling',
    'G51': 'Scaling',
    'G52': 'Set Work Coordinate System',
    'G53': 'Non-Modal Machine Coordinate Selection',
    'G54': 'Select Work Coordinate System #1',
    'G55': 'Select Work Coordinate System #2',
    'G56': 'Select Work Coordinate System #3',
    'G57': 'Select Work Coordinate System #4',
    'G58': 'Select Work Coordinate System #5',
    'G59': 'Select Work Coordinate System #6',
    'G60': 'Uni-Directional Positioning',
    'G61': 'Exact Stop Mode',
    'G64': 'Cancel',
    'G65': 'Macro Subprogram Call Option',
    'G66': 'Modal Macro Subprogram Call Option',
    'G67': 'Modal Macro Subprogram Call Cancel',
    'G68': 'Rotation',
    'G69': 'Cancel G68 Rotation',
    'G70': 'Bolt Hole Circle',
    'G71': 'Bolt Hole Arc',
    'G72': 'Bolt Holes Along an Angle',
    'G73': 'High-Speed Peck Drilling Canned Cycle',
    'G74': 'Reverse Tap Canned Cycle',
    'G76': 'Fine Boring Canned Cycle',
    'G77': 'Back Bore Canned Cycle',
    'G80': 'Canned Cycle Cancel',
    'G81': 'Drill Canned Cycle',
    'G82': 'Spot Drill Canned Cycle',
    'G83': 'Normal Peck Drilling Canned Cycle',
    'G84': 'Tapping Canned Cycle',
    'G85': 'Boring Canned Cycle',
    'G86': 'Bore and Stop Canned Cycle',
    'G89': 'Bore In, Dwell, Bore Out Canned Cycle',
    'G90': 'Absolute Position Command',
    'G91': 'Incremental Position Command',
    'G92': 'Set Work Coordinate Systems Shift Value',
    'G93': 'Inverse Time Feed Mode',
    'G94': 'Feed Per Minute Mode',
    'G95': 'Feed per Revolution',
    'G98': 'Canned Cycle Initial Point Return',
    'G99': 'Canned Cycle R Plane Return',
    'G100': 'Cancel Mirror Image',
    'G101': 'Enable Mirror Image',
    'G103': 'Limit Block Buffering',
    'G107': 'Cylindrical Mapping',
    'G110': 'Work coordinate #7',
    'G111': 'Work coordinate #8',
    'G112': 'Work coordinate #9',
    'G113': 'Work coordinate #10',
    'G114': 'Work coordinate #11',
    'G115': 'Work coordinate #12',
    'G116': 'Work coordinate #13',
    'G117': 'Work coordinate #14',
    'G118': 'Work coordinate #15',
    'G119': 'Work coordinate #16',
    'G120': 'Work coordinate #17',
    'G121': 'Work coordinate #18',
    'G122': 'Work coordinate #19',
    'G123': 'Work coordinate #20',
    'G124': 'Work coordinate #21',
    'G125': 'Work coordinate #22',
    'G126': 'Work coordinate #23',
    'G127': 'Work coordinate #24',
    'G128': 'Work coordinate #25',
    'G129': 'Work coordinate #26',
    'G136': 'Automatic Work Offset Center Measurement',
    'G141': '3D+ Cutter Compensation',
    'G143': '5-Axis Tool Length Compensation +',
    'G150': 'General Purpose Pocket Milling',
    'G154': 'Select Work Coordinates P1-P99',
    'G156': 'Broaching Canned Cycle',
    'G167': 'Modify Setting',
    'G174': 'CCW Non-Vertical Rigid Tap',
    'G184': 'CW Non-Vertical Rigid Tap',
    'G187': 'Setting the Smoothness Level',
    'G234': 'Tool Center Point Control (TCPC)',
    'G253': 'Orient Spindle Normal To Feature Coordinate System',
    'G254': 'Dynamic Work Offset (DWO)',
    'G255': 'Cancel Dynamic Work Offset (DWO)',
    'G266': 'Visible Axes Linear Rapid % Motion',
    'G268': 'Enable Feature Coordinate System',
    'G269': 'Disable Feature Coordinate System',
    'G280': 'Disable Safe Run',
    'G281': 'Enable Safe Run',
  };
  const M_MILL = {
    'M00': 'Stop Program',
    'M01': 'Optional Program Stop',
    'M02': 'Program End',
    'M03': 'Spindle Forward Command',
    'M04': 'Spindle Reverse Command',
    'M05': 'Spindle Stop Command',
    'M06': 'Tool Change',
    'M07': 'Shower Coolant On',
    'M08': 'Coolant On',
    'M09': 'Coolant Off',
    'M10': 'Engage 4th Axis Brake',
    'M11': 'Release 4th Axis Brake',
    'M12': 'Engage 5th Axis Brake',
    'M13': 'Release 5th Axis Brake',
    'M16': 'Tool Change',
    'M19': 'Orient Spindle',
    'M21': 'Optional User M Function with M-Fin',
    'M22': 'Optional User M Function with M-Fin',
    'M23': 'Optional User M Function with M-Fin',
    'M24': 'Optional User M Function with M-Fin',
    'M25': 'Optional User M Function with M-Fin',
    'M29': 'Set Output Relay with M-Fin',
    'M30': 'Program End and Reset',
    'M31': 'Chip Conveyor Forward',
    'M33': 'Chip Conveyor Stop',
    'M34': 'Coolant Increment',
    'M35': 'Coolant Decrement',
    'M36': 'Pallet Part Ready',
    'M39': 'Rotate Tool Turret',
    'M41': 'Low Gear Override',
    'M42': 'High Gear Override',
    'M46': 'Qn Pmm Jump to Line',
    'M48': 'Validate That The Current Program is Appropriate for Loaded Pallet',
    'M50': 'Pallet Change Sequence',
    'M51': 'Set Optional User M-codes',
    'M52': 'Set Optional User M-codes',
    'M53': 'Set Optional User M-codes',
    'M54': 'Set Optional User M-codes',
    'M55': 'Set Optional User M-codes',
    'M59': 'Set Output Relay',
    'M61': 'Clear Optional User M-codes',
    'M62': 'Clear Optional User M-codes',
    'M63': 'Clear Optional User M-codes',
    'M64': 'Clear Optional User M-codes',
    'M65': 'Clear Optional User M-codes',
    'M69': 'Clear Output Relay',
    'M70': 'Workholding Clamp',
    'M71': 'Workholding Unclamp',
    'M73': 'Tool Air Blast (TAB) On',
    'M74': 'Tool Air Blast (TAB) Off',
    'M75': 'Set G35 or G136 Reference Point',
    'M78': 'Alarm if Skip Signal Found',
    'M79': 'Alarm if Skip Signal Not Found',
    'M80': 'Auto Door Open',
    'M81': 'Auto Door Close',
    'M82': 'Tool Unclamp',
    'M83': 'Auto Air Gun On',
    'M84': 'Auto Air Gun Off',
    'M86': 'Tool Clamp',
    'M88': 'Through-Spindle Coolant On',
    'M89': 'Through-Spindle Coolant Off',
    'M90': 'Fixture Clamp Input On',
    'M91': 'Fixture Clamp Input Off',
    'M95': 'Sleep Mode',
    'M96': 'Jump If No Input',
    'M97': 'Local Sub-Program Call',
    'M98': 'Sub-Program Call',
    'M99': 'Sub-Program Return or Loop',
    'M104': 'Probe Arm Extend',
    'M105': 'Probe Arm Retract',
    'M109': 'Interactive User Input',
    'M116': 'Vise Air Chips Blast On',
    'M117': 'Vise Air Chips Blast Off',
    'M130': 'Display Media',
    'M131': 'Cancel Display Media',
    'M138': 'Spindle Speed Variation On',
    'M139': 'Spindle Speed Variation Off',
    'M140': 'MQL On Continuous Mode',
    'M141': 'MQL On Single Squirt Mode',
    'M142': 'Stop MQL',
    'M158': 'Mist Condenser On',
    'M159': 'Mist Condenser Off',
    'M160': 'Cancel Active PulseJet',
    'M161': 'PulseJet Continuous Mode',
    'M162': 'PulseJet Single Event Mode',
    'M163': 'PulseJet Modal Mode',
    'M180': 'Auto Window Open',
    'M181': 'Auto Window Close',
    'M183': 'Auto Air Hole Blast On',
    'M184': 'Auto Air Hole Blast Off',
    'M199': 'Pallet / Part Load or Program End',
    'M300': 'APL/Robot Custom Sequence',
  };
  const G_LATHE = {
    'G00': 'Rapid Motion Positioning',
    'G01': 'Linear Interpolation Motion',
    'G02': 'CW Circular Interpolation Motion',
    'G03': 'CCW Circular Interpolation Motion',
    'G04': 'Dwell',
    'G09': 'Exact Stop',
    'G10': 'Set Offsets',
    'G12': 'Circular Pocket Milling CW',
    'G13': 'Circular Pocket Milling CCW',
    'G14': 'Secondary Spindle Swap',
    'G15': 'Secondary Spindle Swap Cancel',
    'G17': 'XY Plane',
    'G18': 'XZ Plane',
    'G19': 'YZ Plane',
    'G20': 'Select Inches',
    'G21': 'Select Metric',
    'G28': 'Return To Machine Zero Point',
    'G29': 'Return From Reference Point',
    'G31': 'Skip Function',
    'G32': 'Thread Cutting',
    'G40': 'Tool Nose Compensation Cancel',
    'G41': 'Tool Nose Compensation (TNC) Left',
    'G42': 'Tool Nose Compensation (TNC) Right',
    'G43': 'Tool Length Compensation + (Add)',
    'G47': 'Text Engraving',
    'G50': 'Spindle Speed Limit',
    'G52': 'Set Local Coordinate System FANUC',
    'G53': 'Machine Coordinate Selection',
    'G54': 'Coordinate System #1 FANUC',
    'G55': 'Coordinate System #2 FANUC',
    'G56': 'Coordinate System #3 FANUC',
    'G57': 'Coordinate System #4 FANUC',
    'G58': 'Coordinate System #5 FANUC',
    'G59': 'Coordinate System #6 FANUC',
    'G61': 'Exact Stop Modal',
    'G64': 'Exact Stop Cancel G61',
    'G65': 'Macro Subprogram Call Option',
    'G66': 'Modal Macro Subprogram Call Option',
    'G67': 'Modal Macro Subprogram Call Cancel',
    'G68': 'Rotation',
    'G69': 'Cancel G68 Rotation',
    'G70': 'Finishing Cycle',
    'G71': 'O.D./I.D. Stock Removal Cycle',
    'G72': 'End Face Stock Removal Cycle',
    'G73': 'Irregular Path Stock Removal Cycle',
    'G74': 'End Face Grooving Cycle',
    'G75': 'O.D./I.D. Grooving Cycle',
    'G76': 'Threading Cycle, Multiple Pass',
    'G80': 'Canned Cycle Cancel',
    'G81': 'Drill Canned Cycle',
    'G82': 'Spot Drill Canned Cycle',
    'G83': 'Normal Peck Drilling Canned Cycle',
    'G84': 'Tapping Canned Cycle',
    'G85': 'Boring Canned Cycle',
    'G86': 'Bore and Stop Canned Cycle',
    'G89': 'Bore and Dwell Canned Cycle',
    'G90': 'O.D./I.D. Turning Cycle',
    'G92': 'Threading Cycle',
    'G94': 'End Facing Cycle',
    'G95': 'Live Tooling Rigid Tap (Face)',
    'G96': 'Constant Surface Speed On',
    'G97': 'Constant Surface Speed Off',
    'G98': 'Feed Per Minute',
    'G99': 'Feed Per Revolution',
    'G100': 'Disable Mirror Image',
    'G101': 'Enable Mirror Image',
    'G103': 'Limit Block Lookahead',
    'G105': 'Servo Bar Command',
    'G107': 'Cylindrical Mapping',
    'G110': 'Coordinate System #7',
    'G111': 'Coordinate System #8',
    'G112': 'XY to XC Interpolation',
    'G113': 'Cancel G112',
    'G114': 'Coordinate System #9',
    'G115': 'Coordinate System #10',
    'G116': 'Coordinate System #11',
    'G117': 'Coordinate System #12',
    'G118': 'Coordinate System #13',
    'G119': 'Coordinate System #14',
    'G120': 'Coordinate System #15',
    'G121': 'Coordinate System #16',
    'G122': 'Coordinate System #17',
    'G123': 'Coordinate System #18',
    'G124': 'Coordinate System #19',
    'G125': 'Coordinate System #20',
    'G126': 'Coordinate System #21',
    'G127': 'Coordinate System #22',
    'G128': 'Coordinate System #23',
    'G129': 'Coordinate System #24',
    'G154': 'Select Work Coordinates P1-99',
    'G156': 'Broaching Canned Cycle',
    'G167': 'Modify Setting',
    'G170': 'Cancel G171/G172',
    'G171': 'Radius Programming Override',
    'G172': 'Diameter Programming Override',
    'G184': 'Reverse Tapping Canned Cycle For Left Hand Threads',
    'G186': 'Reverse Live Tool Rigid Tap (For Left Hand Threads)',
    'G187': 'Accuracy Control',
    'G195': 'Forward Live Tool Radial Tapping (Diameter)',
    'G196': 'Reverse Live Tool Radial Tapping (Diameter)',
    'G198': 'Disengage Synchronous Spindle Control',
    'G199': 'Engage Synchronous Spindle Control',
    'G200': 'Index on the Fly',
    'G211': 'Manual Tool Setting',
    'G212': 'Auto Tool Setting',
    'G234': 'Tool Center Point Control (TCPC)',
    'G241': 'Radial Drill Canned Cycle',
    'G242': 'Radial Spot Drill Canned Cycle',
    'G243': 'Radial Normal Peck Drilling Canned Cycle',
    'G245': 'Radial Boring Canned Cycle',
    'G246': 'Radial Bore and Stop Canned Cycle',
    'G249': 'Radial Bore and Dwell Canned Cycle',
    'G250': 'Cancel Scaling',
    'G251': 'Scaling',
    'G254': 'Dynamic Work Offset (DWO)',
    'G255': 'Cancel Dynamic Work Offset (DWO)',
    'G266': 'Visible Axes Linear Rapid %Motion',
    'G268': 'Enable Feature Coordinate System',
    'G269': 'Disable Feature Coordinate System',
    'G280': 'Disable Safe Run',
    'G281': 'Enable Safe Run',
    'G390': 'Absolute Position Command',
    'G391': 'Incremental Position Command',
  };
  const M_LATHE = {
    'M00': 'Stop Program',
    'M01': 'Optional Program Stop',
    'M02': 'Program End',
    'M03': 'Spindle On Fwd',
    'M04': 'Spindle On Rev',
    'M05': 'Spindle Stop',
    'M08': 'Coolant On',
    'M09': 'Coolant Off',
    'M10': 'Chuck Clamp',
    'M11': 'Chuck Unclamp',
    'M12': 'Auto Jet Air Blast On (Optional)',
    'M13': 'Auto Jet Air Blast Off (Optional)',
    'M14': 'Main Spindle Brake On (Optional C-Axis)',
    'M15': 'Main Spindle Brake Off (Optional C-Axis)',
    'M17': 'Turret Rotation Fwd',
    'M18': 'Turret Rotation Rev',
    'M19': 'Orient Spindle (Optional)',
    'M21': 'Tailstock Advance (Optional)',
    'M22': 'Tailstock Retract (Optional)',
    'M23': 'Chamfer Out of Thread On',
    'M24': 'Chamfer Out of Thread Off',
    'M30': 'End of Program and Reset',
    'M31': 'Chip Auger Forward (Optional)',
    'M33': 'Chip Auger Stop (Optional)',
    'M35': 'Parts Catcher Part-Off Position',
    'M36': 'Parts Catcher On (Optional)',
    'M37': 'Parts Catcher Off (Optional)',
    'M38': 'Spindle Speed Variation On',
    'M39': 'Spindle Speed Variation Off',
    'M41': 'Low Gear (Optional)',
    'M42': 'High Gear (Optional)',
    'M43': 'Turret Unlock (Service Use Only)',
    'M44': 'Turret Lock (Service Use Only)',
    'M51': 'Turn On Built-In M-Code Relay',
    'M52': 'Turn On Built-In M-Code Relay',
    'M53': 'Turn On Built-In M-Code Relay',
    'M54': 'Turn On Built-In M-Code Relay',
    'M55': 'Turn On Built-In M-Code Relay',
    'M59': 'Turn On Output Relay',
    'M61': 'Turn Off Built-In M-Code Relay',
    'M62': 'Turn Off Built-In M-Code Relay',
    'M63': 'Turn Off Built-In M-Code Relay',
    'M64': 'Turn Off Built-In M-Code Relay',
    'M65': 'Turn Off Built-In M-Code Relay',
    'M69': 'Turn Off Output Relay',
    'M78': 'Alarm if Skip Signal Found',
    'M79': 'Alarm if Skip Signal Not Found',
    'M85': 'Automatic Door Open (Optional)',
    'M86': 'Automatic Door Close (Optional)',
    'M88': 'High Pressure Coolant On (Optional)',
    'M89': 'High Pressure Coolant Off (Optional)',
    'M90': 'Fixture Clamp Input On',
    'M91': 'Fixture Clamp Input Off',
    'M95': 'Sleep Mode',
    'M96': 'Jump If No Signal',
    'M97': 'Local Subprogram Call',
    'M98': 'Subprogram Call',
    'M99': 'Subprogram Return Or Loop',
    'M104': 'Probe Arm Extend (Optional)',
    'M105': 'Probe Arm Retract (Optional)',
    'M109': 'Interactive User Input',
    'M110': 'Secondary Spindle Chuck Clamp (Optional)',
    'M111': 'Secondary Spindle Chuck Unclamp (Optional)',
    'M112': 'Secondary Spindle Air Blast On (Optional)',
    'M113': 'Secondary Spindle Air Blast Off (Optional)',
    'M114': 'Secondary Spindle Brake On (Optional)',
    'M115': 'Secondary Spindle Brake Off (Optional)',
    'M119': 'Secondary Spindle Orient (Optional)',
    'M121': 'Built-In M-Codes Relays with M-Fin',
    'M122': 'Built-In M-Codes Relays with M-Fin',
    'M123': 'Built-In M-Codes Relays with M-Fin',
    'M124': 'Built-In M-Codes Relays with M-Fin',
    'M125': 'Built-In M-Codes Relays with M-Fin',
    'M126': 'Built-In M-Codes Relays with M-Fin',
    'M129': 'Turn On M-Code Relay with M-Fin',
    'M130': 'Display Media',
    'M131': 'Cancel Display Media',
    'M133': 'Live Tool Fwd (Optional)',
    'M134': 'Live Tool Rev (Optional)',
    'M135': 'Live Tool Stop (Optional)',
    'M138': 'Spindle Speed Variation On',
    'M139': 'Spindle Speed Variation Off',
    'M143': 'Secondary Spindle Forward (Optional)',
    'M144': 'Secondary Spindle Reverse (Optional)',
    'M145': 'Secondary Spindle Stop (Optional)',
    'M146': 'Steady Rest Clamp (Optional)',
    'M147': 'Steady Rest Unclamp (Optional)',
    'M158': 'Mist Condenser On',
    'M159': 'Mist Condenser Off',
    'M170': 'Engage 4th Axis Brake',
    'M171': 'Release 4th Axis Brake',
    'M174': 'Programmable Main Chuck Pressure Adjustment',
    'M175': 'Programmable Sub-Spindle Chuck Pressure Adjustment',
    'M183': 'Auto Air Hole Blast On',
    'M184': 'Auto Air Hole Blast Off',
    'M214': 'Live Tool Brake On',
    'M215': 'Live Tool Brake Off',
    'M219': 'Live Tool Orient (Optional)',
    'M299': 'APL / Part Load / or Program End',
    'M300': 'APL/Robot Custom Sequence',
    'M321': 'Engage Tow Along Tailstock',
    'M322': 'Disengage Tow Along Tailstock',
    'M334': 'P-Cool Increment',
    'M335': 'P-Cool Decrement',
    'M373': 'Tool Air Blast (TAB) On',
    'M374': 'Tool Air Blast (TAB) Off',
    'M388': 'Through-Spindle Coolant On',
    'M389': 'Through-Spindle Coolant Off',
  };
  const MULTI_G = new Set(['G107', 'G141', 'G143', 'G234', 'G253', 'G254', 'G255', 'G268', 'G269']);
  const MULTI_M = new Set(['M10', 'M11', 'M12', 'M13']);
  M_MILL.M10 = 'Engage 4th axis brake'; M_MILL.M11 = 'Release 4th axis brake'; M_MILL.M12 = 'Engage 5th axis brake'; M_MILL.M13 = 'Release 5th axis brake';

  // ----------------------------------------------------------
  // NL RULES  (natural-language pattern → gcode string)
  // Add new rules here. Order matters — first match wins.
  // ----------------------------------------------------------

  const NL_RULES = [
    { pattern: /quick\s+tool\s+change\s+T(\d+)/i,
      convert: m => {
        const t = m[1].replace(/^0+(?=\d)/, '').padStart(2, '0');
        const h = m[1].replace(/^0+(?=\d)/, '').padStart(2, '0');
        return `T${t} M06\nG00 G90 G40 G49 G54\nG00 G54 X0 Y0\nS1000 M03\nG43 H${h} Z0.1\nM08`;
      }
    },
    { pattern: /(?:change\s+tool\s+to|tool\s+change\s+to?|use\s+tool|load\s+tool|select\s+tool|switch\s+to\s+tool)\s+T?(\d+)/i,
      convert: m => { const t = m[1].replace(/^0+(?=\d)/, '').padStart(2, '0'); return `T${t} M06`; } },
    { pattern: /^T(\d+)\s+M0?6$/i,
      convert: m => { const t = m[1].replace(/^0+(?=\d)/, '').padStart(2, '0'); return `T${t} M06`; } },
    { pattern: /(?:spindle\s+(?:on|start|cw|clockwise)|start\s+spindle|turn\s+on\s+spindle)(?:\s+(?:at\s+)?(\d+)(?:\s*rpm)?)?/i,
      convert: m => m[1] ? `S${m[1]} M03` : `M03` },
    { pattern: /(?:spindle\s+(?:ccw|counterclockwise|reverse)|reverse\s+spindle)(?:\s+(?:at\s+)?(\d+)(?:\s*rpm)?)?/i,
      convert: m => m[1] ? `S${m[1]} M04` : `M04` },
    { pattern: /(?:set\s+spindle(?:\s+speed)?\s+to|spindle\s+speed)\s+(\d+)(?:\s*rpm)?/i,
      convert: m => `S${m[1]} M03` },
    { pattern: /(?:stop\s+spindle|spindle\s+(?:off|stop))/i, convert: () => 'M05' },
    { pattern: /(?:\bcss\b|constant\s+surface\s+speed|surface\s+speed|\bg96\b)\s*(?:at|of|to|=|:)?\s*(\d+(?:\.\d+)?)\s*(?:sfm|sfpm|fpm|sf\/m|ft\/min|ft\/m|feet\/min|feet\s+per\s+minute|m\/min|mpm|smm|met(?:er|re)s?\s+per\s+minute)?(?:[\s,;]*(?:and\s+|with\s+(?:a\s+)?)?(?:rpm\s+)?(?:max(?:imum)?|clamp(?:ed)?|limit(?:ed)?(?:\s+to)?|cap(?:ped)?)(?:\s+(?:rpm|speed|spindle))*\s*(?:at|to|of|=|:)?\s*(\d+)(?:\s*rpm)?)?/i,
      convert: m => { const s = m[1], mx = m[2]; return mx ? `G50 S${mx}\nG96 S${s} M03` : `G96 S${s} M03`; } },
    { pattern: /(?:css\s+(?:off|cancel|stop|end)|end\s+css|cancel\s+css|(?:constant\s+)?rpm\s+mode)(?:\s+(\d+)(?:\s*rpm)?)?/i,
      convert: m => m[1] ? `G97 S${m[1]} M03` : `G97` },
    { pattern: /max\s+spindle\s+speed\s+(\d+)/i, convert: m => `G97 S${m[1]} M03` },
    { pattern: /(?:spindle\s+(?:clamp|max|limit))\s+(\d+)/i, convert: m => `G50 S${m[1]}` },
    { pattern: /(?:coolant\s+on|turn\s+on\s+coolant|flood\s+coolant|start\s+coolant)/i, convert: () => 'M08' },
    { pattern: /(?:coolant\s+off|turn\s+off\s+coolant|stop\s+coolant)/i, convert: () => 'M09' },
    { pattern: /(?:mist\s+(?:on|coolant)|coolant\s+mist)/i, convert: () => 'M07' },
    { pattern: /(?:through\s+(?:spindle\s+)?coolant|tsc\s+on|high\s+pressure)/i, convert: () => 'M88' },
    { pattern: /(?:rapid(?:\s+to)?|go\s+rapid\s+to|move\s+rapid(?:ly)?\s+to|position\s+to)\s+((?:[XYZABCUVW]-?(?:\d+\.?\d*|\.\d+)\s*)+?)(?:\s+(?:at|feed|f)\s+(\d+\.?\d*|\.\d+)(?:\s*(?:ipm|fpm|mmpm|mm\/min|in\/min))?)?$/i,
      convert: (m) => { const c = parseCoords(m[1]); return m[2] ? `G00 ${c} F${fmtNum(m[2])}` : `G00 ${c}`; } },
    { pattern: /(?:feed(?:\s+to)?|linear\s+move(?:\s+to)?|mill\s+to|cut\s+to)\s+((?:[XYZABCUVW]-?(?:\d+\.?\d*|\.\d+)\s*)+?)(?:\s+(?:at|feed|f)\s+(\d+\.?\d*|\.\d+)(?:\s*(?:ipm|fpm|mmpm|mm\/min|in\/min))?)?$/i,
      convert: (m) => { const c = parseCoords(m[1]); return m[2] ? `G01 ${c} F${fmtNum(m[2])}` : `G01 ${c}`; } },
    { pattern: /(?:go\s+to|move\s+to|position\s+to)\s+((?:[XYZABCUVW]-?(?:\d+\.?\d*|\.\d+)\s*)+?)(?:\s+(?:at|feed|f)\s+(\d+\.?\d*|\.\d+)(?:\s*(?:ipm|fpm|mmpm|mm\/min|in\/min))?)?$/i,
      convert: (m, ctx) => {
        let modal = 'G00';
        if (ctx && ctx.lastMotionModal) {
          const mModal = ctx.lastMotionModal;
          if (mModal === 'G00' || mModal === 'G01' || mModal === 'G02' || mModal === 'G03') modal = mModal;
        }
        const c = parseCoords(m[1]);
        return m[2] ? `${modal} ${c} F${fmtNum(m[2])}` : `${modal} ${c}`;
      }
    },
    // Arc CW with R
    { pattern: /(?:arc\s+(?:cw|clockwise)|(?<![a-z])cw\s+arc)\s+(?:to\s+)?((?:[XYZABCUVW]-?(?:\d+\.?\d*|\.\d+)\s*)+?)\s*R(-?(?:\d+\.?\d*|\.\d+))(?:\s*I(-?(?:\d+\.?\d*|\.\d+)))?(?:\s*J(-?(?:\d+\.?\d*|\.\d+)))?(?:\s+(?:at|feed|f)\s+(\d+\.?\d*|\.\d+)(?:\s*(?:ipm|fpm|mmpm|mm\/min|in\/min))?)?$/i,
      convert: m => {
        const c = parseCoords(m[1]);
        const f = m[5] ? ` F${fmtNum(m[5])}` : '';
        return `G02 ${c} R${fmtNum(m[2])}${f}`;
      }
    },
    // Arc CW with I/J
    { pattern: /(?:arc\s+(?:cw|clockwise)|(?<![a-z])cw\s+arc)\s+(?:to\s+)?((?:[XYZABCUVW]-?(?:\d+\.?\d*|\.\d+)\s*)+?)(?:\s*I(-?(?:\d+\.?\d*|\.\d+)))?(?:\s*J(-?(?:\d+\.?\d*|\.\d+)))?(?:\s+(?:at|feed|f)\s+(\d+\.?\d*|\.\d+)(?:\s*(?:ipm|fpm|mmpm|mm\/min|in\/min))?)?$/i,
      convert: m => {
        const c = parseCoords(m[1]);
        const f = m[4] ? ` F${fmtNum(m[4])}` : '';
        return `G02 ${c}${m[2] ? ' I' + fmtNum(m[2]) : ''}${m[3] ? ' J' + fmtNum(m[3]) : ''}${f}`;
      }
    },
    // Arc CCW with R
    { pattern: /(?:arc\s+(?:ccw|counterclockwise|counter-clockwise)|ccw\s+arc)\s+(?:to\s+)?((?:[XYZABCUVW]-?(?:\d+\.?\d*|\.\d+)\s*)+?)\s*R(-?(?:\d+\.?\d*|\.\d+))(?:\s*I(-?(?:\d+\.?\d*|\.\d+)))?(?:\s*J(-?(?:\d+\.?\d*|\.\d+)))?(?:\s+(?:at|feed|f)\s+(\d+\.?\d*|\.\d+)(?:\s*(?:ipm|fpm|mmpm|mm\/min|in\/min))?)?$/i,
      convert: m => {
        const c = parseCoords(m[1]);
        const f = m[5] ? ` F${fmtNum(m[5])}` : '';
        return `G03 ${c} R${fmtNum(m[2])}${f}`;
      }
    },
    // Arc CCW with I/J
    { pattern: /(?:arc\s+(?:ccw|counterclockwise|counter-clockwise)|ccw\s+arc)\s+(?:to\s+)?((?:[XYZABCUVW]-?(?:\d+\.?\d*|\.\d+)\s*)+?)(?:\s*I(-?(?:\d+\.?\d*|\.\d+)))?(?:\s*J(-?(?:\d+\.?\d*|\.\d+)))?(?:\s+(?:at|feed|f)\s+(\d+\.?\d*|\.\d+)(?:\s*(?:ipm|fpm|mmpm|mm\/min|in\/min))?)?$/i,
      convert: m => {
        const c = parseCoords(m[1]);
        const f = m[4] ? ` F${fmtNum(m[4])}` : '';
        return `G03 ${c}${m[2] ? ' I' + fmtNum(m[2]) : ''}${m[3] ? ' J' + fmtNum(m[3]) : ''}${f}`;
      }
    },
    { pattern: /(?:dwell|wait|pause)\s+(\d+(?:\.\d+)?)\s*(?:s(?:ec(?:ond)?s?)?|ms|millisec(?:ond)?s?)?/i,
      convert: m => { let v = parseFloat(m[1]); if (/ms|milli/i.test(m[0])) v /= 1000; return `G04 P${v >= 1e21 ? m[1] : +v.toFixed(6)}`; } },   // (never 1e+21 notation)
    { pattern: /(?:home\s+z|z\s+home|retract\s+z)/i, convert: () => 'G28 G91 Z0.\nG90' },
    { pattern: /(?:go\s+(?:to\s+)?(?:machine\s+)?home|return\s+to\s+(?:machine\s+)?home|home\s+(?:all\s+)?axes)/i,
      convert: () => 'G28 G91 Z0.\nG28 X0. Y0.\nG90' },
    { pattern: /(?:optional\s+stop|program\s+(?:optional\s+)?stop)/i, convert: () => 'M01' },
    { pattern: /(?:stop\s+program|program\s+stop\b)/i, convert: () => 'M00' },
    { pattern: /(?:end\s+(?:of\s+)?program|program\s+end)/i, convert: () => 'M30\n%' },
    { pattern: /(?:set\s+)?absolute\s+(?:mode|programming)|use\s+absolute/i, convert: () => 'G90' },
    { pattern: /(?:set\s+)?incremental\s+(?:mode|programming)|use\s+incremental/i, convert: () => 'G91' },
    { pattern: /(?:set\s+)?(?:units?\s+to\s+)?(?:inches?|inch\s+mode|imperial)/i, convert: () => 'G20' },
    { pattern: /(?:set\s+)?(?:units?\s+to\s+)?(?:metric|millim(?:etr(?:es?|s?))?|mm\s+mode)/i, convert: () => 'G21' },
    { pattern: /feed\s+per\s+rev(?:olution)?/i, convert: () => 'G95' },
    { pattern: /feed\s+per\s+min(?:ute)?/i, convert: () => 'G94' },
    { pattern: /(?:set\s+|use\s+)?work\s+offset\s+(?:G?(\d+)|(\d+))/i,
      convert: m => { const n = parseInt(m[1] || m[2]); if (n >= 54 && n <= 59) return `G${n}`; return ({ 1: 'G54', 2: 'G55', 3: 'G56', 4: 'G57', 5: 'G58', 6: 'G59' })[n] || 'G54'; } },
    { pattern: /(?:enable|apply|activate|set|use)\s+tool\s+(?:length\s+)?comp(?:ensation)?\s+H(\d+)/i,
      convert: m => `G43 H${m[1].padStart(2, '0')}` },
    { pattern: /(?:cancel|disable|remove|turn\s+off)\s+tool\s+(?:length\s+)?comp(?:ensation)?/i,
      convert: () => 'G49' },
    { pattern: /cutter\s+comp(?:ensation)?\s+(?:left|climb)\s*(?:D\s*(\d+))?/i,
      convert: m => (m[1] ? `G41 D${m[1]}` : 'G41 D__') },
    { pattern: /cutter\s+comp(?:ensation)?\s+(?:right|conventional)\s*(?:D\s*(\d+))?/i,
      convert: m => (m[1] ? `G42 D${m[1]}` : 'G42 D__') },
    { pattern: /cancel\s+cutter\s+comp(?:ensation)?/i, convert: () => 'G40' },
    { pattern: /(?:drill\s+(?:hole\s+)?at|simple\s+drill)\s+((?:[XYZRQ]-?(?:\d+\.?\d*|\.\d+)\s*)*)(?:F(-?(?:\d+\.?\d*|\.\d+)))?/i,
      convert: (m) => `G81 G99 ${parseCoords(m[1])}${m[2] ? ' F' + m[2] : ''}` },
    { pattern: /(?:peck\s+drill(?:ing)?)\s+((?:[XYZRQ]-?(?:\d+\.?\d*|\.\d+)\s*)*)(?:F(-?(?:\d+\.?\d*|\.\d+)))?/i,
      convert: (m) => `G83 G99 ${parseCoords(m[1])}${m[2] ? ' F' + m[2] : ''}` },
    { pattern: /rigid\s+tap(?:\s+mode)?\s+(\d+)/i, convert: m => `S${m[1]} M03` },   // (Haas G84 taps rigidly by itself; M29 is an output relay with M-Fin)
    { pattern: /(?:tap(?:ping)?(?:\s+(?:hole\s+)?at)?)\s+((?:[XYZR]-?(?:\d+\.?\d*|\.\d+)\s*)*)(?:F(-?(?:\d+\.?\d*|\.\d+)))?/i,
      convert: (m) => `G84 G99 ${parseCoords(m[1])}${m[2] ? ' F' + m[2] : ''}` },
    { pattern: /(?:chip\s+break(?:ing)?\s+drill)\s+((?:[XYZRQ]-?(?:\d+\.?\d*|\.\d+)\s*)*)(?:F(-?(?:\d+\.?\d*|\.\d+)))?/i,
      convert: (m) => `G73 G99 ${parseCoords(m[1])}${m[2] ? ' F' + m[2] : ''}` },
    { pattern: /(?:boring(?:\s+cycle)?|bore)(?:\s+at)?\s+((?:[XYZR]-?(?:\d+\.?\d*|\.\d+)\s*)*)(?:F(-?(?:\d+\.?\d*|\.\d+)))?/i,
      convert: (m) => `G85 G99 ${parseCoords(m[1])}${m[2] ? ' F' + m[2] : ''}` },
    { pattern: /cancel\s+(?:canned\s+)?cycle|end\s+(?:canned\s+)?cycle/i, convert: () => 'G80' },
    { pattern: /(?:select\s+)?XY\s+plane/i, convert: () => 'G17' },
    { pattern: /(?:select\s+)?XZ\s+plane/i, convert: () => 'G18' },
    { pattern: /(?:select\s+)?YZ\s+plane/i, convert: () => 'G19' },
    { pattern: /(?:call\s+sub(?:routine)?|run\s+sub(?:routine)?)\s+O?(\d+)/i,
      convert: m => `M98 P${m[1].padStart(4, '0')}` },
    { pattern: /^(?:comment|;)\s+(.+)/i, convert: m => `(${m[1].toUpperCase()})` },
    { pattern: /(?:rotate\s+coords?|coord\s+rotation)\s+(\d+(?:\.\d+)?)\s*(?:deg(?:rees?)?)?/i,
      convert: m => `G68 X0. Y0. R${m[1]}` },
    { pattern: /cancel\s+(?:coord\s+)?rotation/i, convert: () => 'G69' },
    { pattern: /(?:orient\s+spindle|spindle\s+orient)(?:\s+(\d+(?:\.\d+)?))?/i,
      convert: m => m[1] ? `M19 R${m[1]}` : 'M19' },
    { pattern: /(?:call\s+macro|macro\s+call)\s+(\d+)/i, convert: m => `G65 P${m[1]}` },
    { pattern: /air\s+(?:blast\s+)?on/i, convert: () => (MACHINE.type === 'lathe' ? 'M12' : 'M73') },
    { pattern: /air\s+(?:blast\s+)?off/i, convert: () => (MACHINE.type === 'lathe' ? 'M13' : 'M74') },
    { pattern: /(?:chip\s+)?conveyor\s+(?:on|fwd)/i, convert: () => 'M31' },
    { pattern: /(?:chip\s+)?conveyor\s+off/i, convert: () => 'M33' },
    { pattern: /scale\s+factor\s+(\d+\.?\d*|\.\d+)/i, convert: m => { return `G51 X0. Y0. P${fmtNum(m[1])}`; } },   // (Haas G51: X Y Z is the scaling centre, P the scale factor)
    { pattern: /cancel\s+scale/i, convert: () => 'G50' },
    // Pocket milling
    { pattern: /(?:pocket\s+mill(?:ing)?\s+(?:cw|clockwise)|circular\s+pocket\s+(?:cw|clockwise))/i, convert: () => 'G12' },
    { pattern: /(?:pocket\s+mill(?:ing)?\s+(?:ccw|counterclockwise)|circular\s+pocket\s+(?:ccw|counterclockwise))/i, convert: () => 'G13' },
  ];

  // ----------------------------------------------------------
  // AUTOCOMPLETE SUGGESTIONS
  // Shown in the dropdown and cheat sheet.
  // Add a matching entry here whenever you add a new NL rule.
  // ----------------------------------------------------------

  const NL_SUGGESTIONS = [
    { code: 'safety line', desc: 'G00 G17 G40 G49 G80 G90', type: 'shortcut' },
    { code: 'safety line inch', desc: '+ G20', type: 'shortcut' },
    { code: 'safety line metric', desc: '+ G21', type: 'shortcut' },
    { code: 'program header', desc: 'New program block', type: 'shortcut' },
    { code: 'home z', desc: 'G28 G91 Z0.', type: 'shortcut' },
    { code: 'home all', desc: 'G28 Z + XY', type: 'shortcut' },
    { code: 'tool change block', desc: 'Full TC sequence', type: 'shortcut' },
    { code: 'end block', desc: 'Safe end of program', type: 'shortcut' },
    { code: 'css block', desc: 'G50 clamp + G96', type: 'shortcut' },
    { code: 'css off block', desc: 'Back to G97', type: 'shortcut' },
    { code: 'drill block', desc: 'G81 template', type: 'shortcut' },
    { code: 'peck block', desc: 'G83 template', type: 'shortcut' },
    { code: 'tap block', desc: 'S M03 + G84', type: 'shortcut' },
    { code: 'bore block', desc: 'G85 template', type: 'shortcut' },
    { code: 'chip break block', desc: 'G73 template', type: 'shortcut' },
    { code: 'fine bore block', desc: 'G76 template', type: 'shortcut' },
    { code: 'part zero', desc: 'G00 to X0 Y0 in G54', type: 'shortcut' },
    { code: 'clear z', desc: 'G00 Z1.', type: 'shortcut' },
    { code: 'wcs block', desc: 'G10 offset set', type: 'shortcut' },
    { code: 'sub block', desc: 'Subroutine template', type: 'shortcut' },
    { code: 'probe block', desc: 'Renishaw stub', type: 'shortcut' },
    { code: 'optional stop', desc: 'M01', type: 'shortcut' },
    { code: 'mist on', desc: 'M07', type: 'shortcut' },
    { code: 'tsc on', desc: 'M88', type: 'shortcut' },
    
    { code: 'conveyor on / off', desc: 'M31 / M33', type: 'shortcut' },
    { code: 'quick tool change T##', desc: 'Full tool change block (T## M06, G43 H##, etc.)', type: 'nl' },
    { code: 'change tool to T##', desc: 'T## M06', type: 'nl' },
    { code: 'spindle on ####', desc: 'S#### M03', type: 'nl' },
    { code: 'CSS ### sfm', desc: 'G96 S### M03', type: 'nl' },
    { code: 'CSS ### sfm max #### rpm', desc: 'G50 clamp + G96', type: 'nl' },
    { code: 'CSS off', desc: 'G97', type: 'nl' },
    { code: 'max spindle speed ####', desc: 'G97 S#### M03', type: 'nl' },
    { code: 'spindle clamp ####', desc: 'G50 S####', type: 'nl' },
    { code: 'rapid to X# Y# Z#', desc: 'G00', type: 'nl' },
    { code: 'feed to X# Y# Z# at ##', desc: 'G01 F##', type: 'nl' },
    { code: 'arc clockwise to X# Y# R#', desc: 'G02', type: 'nl' },
    { code: 'arc counterclockwise to X# Y# R#', desc: 'G03', type: 'nl' },
    { code: 'dwell # seconds', desc: 'G04 P#', type: 'nl' },
    { code: 'drill at X# Y# Z# R# F#', desc: 'G81 G99', type: 'nl' },
    { code: 'peck drill X# Y# Z# Q# R# F#', desc: 'G83 G99', type: 'nl' },
    { code: 'tap at X# Y# Z# R# F#', desc: 'G84 G99', type: 'nl' },
    { code: 'chip break drill X# Y# Z# Q# R# F#', desc: 'G73 G99', type: 'nl' },
    { code: 'boring at X# Y# Z# R# F#', desc: 'G85 G99', type: 'nl' },
    { code: 'cancel cycle', desc: 'G80', type: 'nl' },
    { code: 'enable tool comp H##', desc: 'G43 H##', type: 'nl' },
    { code: 'cancel tool comp', desc: 'G49', type: 'nl' },
    { code: 'cutter comp left D##', desc: 'G41 D##', type: 'nl' },
    { code: 'cutter comp right D##', desc: 'G42 D##', type: 'nl' },
    { code: 'cancel cutter comp', desc: 'G40', type: 'nl' },
    { code: 'absolute mode', desc: 'G90', type: 'nl' },
    { code: 'incremental mode', desc: 'G91', type: 'nl' },
    { code: 'work offset 1–6', desc: 'G54–G59', type: 'nl' },
    { code: 'rotate coords ## deg', desc: 'G68 X0. Y0. R##', type: 'nl' },
    { code: 'rigid tap mode ####', desc: 'S#### M03 (G84 taps rigidly)', type: 'nl' },
    { code: 'scale factor #.#', desc: 'G51 X0. Y0. P#.#', type: 'nl' },
    { code: 'end program', desc: 'M30 + %', type: 'nl' },
    { code: 'pocket milling cw', desc: 'G12', type: 'nl' },
    { code: 'pocket milling ccw', desc: 'G13', type: 'nl' },
  ];


  // ----------------------------------------------------------
  // MACHINE TAGS  (which rules belong to a mill, a lathe, or both)
  // Anything not listed here works on both. New lathe / multiaxis rules are added below the tags.
  // ----------------------------------------------------------

  const tagBy = (list, key, map) => list.forEach((x, i) => { const t = map[key(x, i)]; if (t) { x.m = t.m || t; if (t.multi) x.multi = true; } });
  const MILL = 'mill', LATHE = 'lathe';
  tagBy(SHORTCUTS, (x) => x.name, {
    'safety line': MILL, 'safety line inch': MILL, 'safety line metric': MILL, 'home z': MILL, 'home all': MILL, 'tool change block': MILL,
    'end block': MILL, 'drill block': MILL, 'peck block': MILL, 'tap block': MILL, 'bore block': MILL, 'chip break block': MILL,
    'fine bore block': MILL, 'part zero': MILL, 'clear z': MILL, 'wcs block': MILL, 'probe block': MILL,
    'css block': LATHE, 'css off block': LATHE, 'max spindle speed': LATHE, 'spindle clamp': LATHE,
    'b axis index': { m: MILL, multi: true },
  });
  const NL_MILL = [0, 1, 2, 23, 24, 32, 33, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 47, 49, 52, 53, 54, 60, 61, 62, 63], NL_LATHE = [7, 8, 9, 10];
  NL_RULES.forEach((r, i) => { if (NL_MILL.includes(i)) r.m = MILL; else if (NL_LATHE.includes(i)) r.m = LATHE; });
  NL_RULES[16].skipIf = { lathe: /\bmill\s+to\b/i };   // ("mill to" is a mill phrase)
  NL_RULES[5].skipIf = { mill: /\bmax\s+spindle\s+speed\b/i };   // ("max spindle speed" is the lathe's G97 / G50 wording)
  tagBy(NL_SUGGESTIONS, (x) => x.code, {
    'safety line': MILL, 'safety line inch': MILL, 'safety line metric': MILL, 'home z': MILL, 'home all': MILL, 'tool change block': MILL,
    'end block': MILL, 'css block': LATHE, 'css off block': LATHE, 'drill block': MILL, 'peck block': MILL, 'tap block': MILL, 'bore block': MILL,
    'chip break block': MILL, 'fine bore block': MILL, 'part zero': MILL, 'clear z': MILL, 'wcs block': MILL, 'probe block': MILL,
    'quick tool change T##': MILL, 'change tool to T##': MILL, 'CSS ### sfm': LATHE, 'CSS ### sfm max #### rpm': LATHE, 'CSS off': LATHE,
    'max spindle speed ####': LATHE, 'spindle clamp ####': LATHE, 'drill at X# Y# Z# R# F#': MILL, 'peck drill X# Y# Z# Q# R# F#': MILL,
    'tap at X# Y# Z# R# F#': MILL, 'chip break drill X# Y# Z# Q# R# F#': MILL, 'boring at X# Y# Z# R# F#': MILL, 'enable tool comp H##': MILL,
    'cancel tool comp': MILL, 'cutter comp left D##': MILL, 'cutter comp right D##': MILL, 'cancel cutter comp': MILL, 'rotate coords ## deg': MILL,
    'rigid tap mode ####': MILL, 'scale factor #.#': MILL, 'rapid to X# Y# Z#': MILL, 'feed to X# Y# Z# at ##': MILL, 'arc clockwise to X# Y# R#': MILL, 'arc counterclockwise to X# Y# R#': MILL, 'pocket milling cw': MILL, 'pocket milling ccw': MILL,
  });

  // ---- lathe-only additions (turning phrases; a lathe knows X, Z and the incremental U, W) ----
  const NUM = '(?:\\d+\\.?\\d*|\\.\\d+)', LCO = '((?:[XZUW]-?' + NUM + '\\s*)+?)';
  const toolNo = (v) => v.replace(/^0+(?=\d)/, '').padStart(2, '0');
  const lathe = (o) => Object.assign({ m: LATHE }, o);
  SHORTCUTS.push(
    lathe({ name: 'safety line', pattern: /^(?:safety\s+line(?:\s+for\s+lathe)?|lathe\s+safety|safe\s+start|init\s+line)$/i, desc: 'Lathe safety line', convert: () => 'G00 G18 G40 G80 G99' }),
    lathe({ name: 'safety line inch', pattern: /^(?:safety\s+line\s+inch|inch\s+safety|safe\s+start\s+inch)$/i, desc: 'Lathe safety line (inch)', convert: () => 'G00 G18 G20 G40 G80 G99' }),
    lathe({ name: 'safety line metric', pattern: /^(?:safety\s+line\s+metric|metric\s+safety|safe\s+start\s+metric)$/i, desc: 'Lathe safety line (metric)', convert: () => 'G00 G18 G21 G40 G80 G99' }),
    lathe({ name: 'home x', pattern: /^(?:home\s+x|x\s+home|retract\s+x)$/i, desc: 'Home X (G28 U0.)', convert: () => 'G28 U0.' }),
    lathe({ name: 'home z', pattern: /^(?:home\s+z|z\s+home|retract\s+z)$/i, desc: 'Home Z (G28 W0.)', convert: () => 'G28 W0.' }),
    lathe({ name: 'home all', pattern: /^(?:home\s+all|home\s+xz|home\s+xyz|return\s+home|go\s+home)$/i, desc: 'Home X then Z', convert: () => 'G28 U0.\nG28 W0.' }),
    lathe({ name: 'tool change block', pattern: /^(?:tool\s+change\s+block|tc\s+block)$/i, desc: 'Full lathe tool change sequence', convert: () => 'M05\nM09\nG28 U0.\nG28 W0.\nT____\nG97 S____ M03\nG54\nM08' }),
    lathe({ name: 'end block', pattern: /^(?:end\s+block|program\s+end\s+block|safe\s+end)$/i, desc: 'Safe end-of-program block (lathe)', convert: () => 'M05\nM09\nG28 U0.\nG28 W0.\nM30\n%' }),
    lathe({ name: 'part zero', pattern: /^(?:part\s+zero|go\s+to\s+zero|xz\s+zero|move\s+to\s+zero)$/i, desc: 'Rapid to part zero in G54', convert: () => 'G00 G54 X0. Z0.' }),
    lathe({ name: 'clear z', pattern: /^(?:clear\s+z|z\s+clear|z\s+safe|safe\s+z)$/i, desc: 'G00 Z to safe distance', convert: () => 'G00 Z.1' }),
    lathe({ name: 'wcs block', pattern: /^(?:wcs\s+block|work\s+coord\s+block|set\s+wcs)$/i, desc: 'G10 work coord set (lathe)', convert: () => 'G10 L2 P1 X__. Z__.' }),
  );
  NL_RULES.push(
    lathe({ pattern: new RegExp('(?:turn\\s+to|face\\s+to)\\s+' + LCO + '(?:\\s+(?:at|feed|f)\\s+(' + NUM + ')(?:\\s*(?:ipr|mmpr|in\\/rev|mm\\/rev|ipm|mm\\/min))?)?$', 'i'),
      convert: (m) => { const c = parseCoords(m[1]); return m[2] ? `G01 ${c} F${fmtNum(m[2])}` : `G01 ${c}`; } }),
    lathe({ pattern: /(?:change\s+tool\s+to|tool\s+change\s+to?|use\s+tool|load\s+tool|select\s+tool|switch\s+to\s+tool)\s+T?(\d+)(?:\s+(?:offset|off|wear)\s+(\d+))?/i,
      convert: (m) => { const t = toolNo(m[1]), o = toolNo(m[2] != null ? m[2] : m[1]); return t.length > 2 || o.length > 2 ? null : `T${t}${o}`; } }),
    lathe({ pattern: /(?:home\s+z|z\s+home|retract\s+z)/i, convert: () => 'G28 W0.' }),
    lathe({ pattern: /(?:home\s+x|x\s+home|retract\s+x)/i, convert: () => 'G28 U0.' }),
    lathe({ pattern: /(?:go\s+(?:to\s+)?(?:machine\s+)?home|return\s+to\s+(?:machine\s+)?home|home\s+(?:all\s+)?axes)/i, convert: () => 'G28 U0.\nG28 W0.' }),
    lathe({ pattern: /feed\s+per\s+rev(?:olution)?/i, convert: () => 'G99' }),
    lathe({ pattern: /feed\s+per\s+min(?:ute)?/i, convert: () => 'G98' }),
    lathe({ pattern: /cancel\s+(?:tool\s+)?nose\s+comp(?:ensation)?/i, convert: () => 'G40' }),
    lathe({ pattern: /(?:tool\s+)?nose\s+comp(?:ensation)?\s+left/i, convert: () => 'G41' }),
    lathe({ pattern: /(?:tool\s+)?nose\s+comp(?:ensation)?\s+right/i, convert: () => 'G42' }),
    lathe({ pattern: new RegExp('rough(?:ing)?\\s+turn(?:ing)?\\s+N?(\\d+)\\s+(?:to\\s+)?N?(\\d+)((?:\\s+[DRUWF]\\s*' + NUM + ')*)$', 'i'),
      convert: (m) => { const k = {}; String(m[3] || '').replace(new RegExp('([DRUWF])\\s*(' + NUM + ')', 'gi'), (_, l, v) => { k[l.toUpperCase()] = fmtNum(v); return ''; });
        return `G71 U${k.D || '__.'} R${k.R || '__.'}\nG71 P${m[1]} Q${m[2]}${k.U ? ' U' + k.U : ''}${k.W ? ' W' + k.W : ''}${k.F ? ' F' + k.F : ''}`; } }),
    lathe({ pattern: new RegExp('finish(?:ing)?\\s+(?:pass|cycle)\\s+N?(\\d+)\\s+(?:to\\s+)?N?(\\d+)(?:\\s+F\\s*(' + NUM + '))?$', 'i'),
      convert: (m) => `G70 P${m[1]} Q${m[2]}${m[3] ? ' F' + fmtNum(m[3]) : ''}` }),
    lathe({ pattern: new RegExp('thread(?:ing)?(?:\\s+to)?\\s+' + LCO + '\\s*(?:pitch|lead|f)\\s*(' + NUM + ')$', 'i'),
      convert: (m) => `G32 ${parseCoords(m[1])} F${fmtNum(m[2])}` }),
  );
  NL_SUGGESTIONS.push(
    lathe({ code: 'safety line', desc: 'G00 G18 G40 G80 G99', type: 'shortcut' }),
    lathe({ code: 'safety line inch', desc: '+ G20', type: 'shortcut' }),
    lathe({ code: 'safety line metric', desc: '+ G21', type: 'shortcut' }),
    lathe({ code: 'home x', desc: 'G28 U0.', type: 'shortcut' }),
    lathe({ code: 'home z', desc: 'G28 W0.', type: 'shortcut' }),
    lathe({ code: 'home all', desc: 'G28 U0. + W0.', type: 'shortcut' }),
    lathe({ code: 'tool change block', desc: 'Full lathe TC sequence', type: 'shortcut' }),
    lathe({ code: 'end block', desc: 'Safe end of program', type: 'shortcut' }),
    lathe({ code: 'part zero', desc: 'G00 to X0 Z0 in G54', type: 'shortcut' }),
    lathe({ code: 'clear z', desc: 'G00 Z.1', type: 'shortcut' }),
    lathe({ code: 'wcs block', desc: 'G10 offset set', type: 'shortcut' }),
    lathe({ code: 'change tool to T## offset ##', desc: 'T#### (tool + offset)', type: 'nl' }),
    lathe({ code: 'rapid to X# Z#', desc: 'G00', type: 'nl' }),
    lathe({ code: 'feed to X# Z# at ##', desc: 'G01 F##', type: 'nl' }),
    lathe({ code: 'arc clockwise to X# Z# R#', desc: 'G02', type: 'nl' }),
    lathe({ code: 'arc counterclockwise to X# Z# R#', desc: 'G03', type: 'nl' }),
    lathe({ code: 'turn to X# Z# at #', desc: 'G01 F#', type: 'nl' }),
    lathe({ code: 'face to X# Z# at #', desc: 'G01 F#', type: 'nl' }),
    lathe({ code: 'rough turn N## N## D# R# U# W# F#', desc: 'G71 rough turn cycle', type: 'nl' }),
    lathe({ code: 'finish pass N## N## F#', desc: 'G70 finish cycle', type: 'nl' }),
    lathe({ code: 'thread to X# Z# pitch #', desc: 'G32 thread', type: 'nl' }),
    lathe({ code: 'nose comp left / right', desc: 'G41 / G42', type: 'nl' }),
    lathe({ code: 'cancel nose comp', desc: 'G40', type: 'nl' }),
    lathe({ code: 'feed per rev / minute', desc: 'G99 / G98', type: 'nl' }),
  );

  // ---- multiaxis mill additions (only when Multiaxis is checked in mill mode) ----
  const multi = (o) => Object.assign({ m: MILL, multi: true }, o);
  SHORTCUTS.push(
    multi({ name: 'a axis index', pattern: /^(?:a\s+axis\s+index|index\s+a)$/i, desc: 'A-axis index stub', convert: () => 'G00 G90 A__.' }),
    multi({ name: 'c axis index', pattern: /^(?:c\s+axis\s+index|index\s+c)$/i, desc: 'C-axis index stub', convert: () => 'G00 G90 C__.' }),
    multi({ name: 'tcp on', pattern: /^(?:tcp\s+on|tool\s+center\s+point\s+on)$/i, desc: 'Tool center point control on (Haas G234, needs an H code)', convert: () => 'G234 H__' }),
    multi({ name: 'tcp off', pattern: /^(?:tcp\s+off|tool\s+center\s+point\s+off)$/i, desc: 'Tool center point control off (G49 cancels G234)', convert: () => 'G49' }),
  );
  NL_SUGGESTIONS.push(
    multi({ code: 'b axis index', desc: 'B-axis index stub', type: 'shortcut' }),
    multi({ code: 'a axis index', desc: 'A-axis index stub', type: 'shortcut' }),
    multi({ code: 'c axis index', desc: 'C-axis index stub', type: 'shortcut' }),
    multi({ code: 'tcp on', desc: 'G234 H__', type: 'shortcut' }),
    multi({ code: 'tcp off', desc: 'G49', type: 'shortcut' }),
  );

  // ---- more Haas codes: mill, multiaxis and lathe phrases (names and letters follow the Haas Operator's Manual pages) ----
  const mill = (o) => Object.assign({ m: MILL }, o);
  const COORDS = (L) => '((?:[' + L + ']-?' + NUM + '\\s*)+?)';
  SHORTCUTS.push(
    mill({ name: 'exact stop mode', pattern: /^(?:exact\s+stop\s+(?:mode|on)|g61)$/i, desc: 'Exact stop mode (G61, until G64)', convert: () => 'G61' }),
    mill({ name: 'exact stop off', pattern: /^(?:exact\s+stop\s+off|cancel\s+exact\s+stop)$/i, desc: 'Cancel exact stop (G64)', convert: () => 'G64' }),
    mill({ name: 'tool air blast on', pattern: /^(?:tool\s+air\s+blast\s+on|tab\s+on)$/i, desc: 'Tool air blast on (M73)', convert: () => 'M73' }),
    mill({ name: 'tool air blast off', pattern: /^(?:tool\s+air\s+blast\s+off|tab\s+off)$/i, desc: 'Tool air blast off (M74)', convert: () => 'M74' }),
    mill({ name: 'air gun on', pattern: /^(?:air\s+gun\s+on|auto\s+air\s+gun\s+on)$/i, desc: 'Auto air gun on (M83)', convert: () => 'M83' }),
    mill({ name: 'air gun off', pattern: /^(?:air\s+gun\s+off|auto\s+air\s+gun\s+off)$/i, desc: 'Auto air gun off (M84)', convert: () => 'M84' }),
    mill({ name: 'door open', pattern: /^(?:door\s+open|open\s+door)$/i, desc: 'Auto door open (M80)', convert: () => 'M80' }),
    mill({ name: 'door close', pattern: /^(?:door\s+close|close\s+door)$/i, desc: 'Auto door close (M81)', convert: () => 'M81' }),
    mill({ name: 'machine home z', pattern: /^(?:machine\s+z\s+zero|g53\s+z\s+zero)$/i, desc: 'Rapid Z to machine zero (G53)', convert: () => 'G53 G00 Z0.' }),
    mill({ name: 'smoothness cancel', pattern: /^(?:cancel\s+smoothness|smoothness\s+(?:cancel|off|default))$/i, desc: 'Cancel G187, back to Setting 191', convert: () => 'G187' }),
    lathe({ name: 'door open', pattern: /^(?:door\s+open|open\s+door)$/i, desc: 'Auto door open (M85)', convert: () => 'M85' }),
    lathe({ name: 'door close', pattern: /^(?:door\s+close|close\s+door)$/i, desc: 'Auto door close (M86)', convert: () => 'M86' }),
    lathe({ name: 'chuck clamp', pattern: /^(?:chuck\s+clamp|clamp\s+chuck)$/i, desc: 'Main chuck clamp (M10)', convert: () => 'M10' }),
    lathe({ name: 'chuck unclamp', pattern: /^(?:chuck\s+unclamp|unclamp\s+chuck)$/i, desc: 'Main chuck unclamp (M11)', convert: () => 'M11' }),
    lathe({ name: 'tailstock advance', pattern: /^(?:tailstock\s+(?:advance|forward|on)|advance\s+tailstock)$/i, desc: 'Tailstock advance (M21)', convert: () => 'M21' }),
    lathe({ name: 'tailstock retract', pattern: /^(?:tailstock\s+(?:retract|back|off)|retract\s+tailstock)$/i, desc: 'Tailstock retract (M22)', convert: () => 'M22' }),
    lathe({ name: 'parts catcher on', pattern: /^(?:parts\s+catcher\s+on)$/i, desc: 'Parts catcher on (M36)', convert: () => 'M36' }),
    lathe({ name: 'parts catcher off', pattern: /^(?:parts\s+catcher\s+off)$/i, desc: 'Parts catcher off (M37)', convert: () => 'M37' }),
    lathe({ name: 'live tool stop', pattern: /^(?:live\s+tool\s+(?:off|stop)|stop\s+live\s+tool)$/i, desc: 'Live tool stop (M135)', convert: () => 'M135' }),
    lathe({ name: 'sub spindle swap', pattern: /^(?:(?:sub|secondary)\s+spindle\s+swap|swap\s+spindles)$/i, desc: 'Secondary spindle becomes the main spindle (G14)', convert: () => 'G14' }),
    lathe({ name: 'cancel spindle swap', pattern: /^(?:cancel\s+spindle\s+swap|spindle\s+swap\s+off)$/i, desc: 'Cancel G14 (G15)', convert: () => 'G15' }),
    lathe({ name: 'sub spindle stop', pattern: /^(?:(?:sub|secondary)\s+spindle\s+(?:off|stop))$/i, desc: 'Secondary spindle stop (M145)', convert: () => 'M145' }),
    lathe({ name: 'sub chuck clamp', pattern: /^(?:(?:sub|secondary)\s+(?:spindle\s+)?chuck\s+clamp)$/i, desc: 'Secondary chuck clamp (M110)', convert: () => 'M110' }),
    lathe({ name: 'sub chuck unclamp', pattern: /^(?:(?:sub|secondary)\s+(?:spindle\s+)?chuck\s+unclamp)$/i, desc: 'Secondary chuck unclamp (M111)', convert: () => 'M111' }),
    lathe({ name: 'spindle sync off', pattern: /^(?:spindle\s+sync\s+off|sync\s+off)$/i, desc: 'Disengage synchronous spindle control (G198)', convert: () => 'G198' }),
    lathe({ name: 'radius mode', pattern: /^(?:radius\s+(?:mode|programming))$/i, desc: 'X in radius (G171, cancel with G170)', convert: () => 'G171' }),
    lathe({ name: 'diameter mode', pattern: /^(?:diameter\s+(?:mode|programming))$/i, desc: 'X in diameter (G172, cancel with G170)', convert: () => 'G172' }),
    lathe({ name: 'cancel radius diameter mode', pattern: /^(?:cancel\s+(?:radius|diameter|radius\s+diameter)\s+(?:mode|override))$/i, desc: 'Back to Setting 285 (G170)', convert: () => 'G170' }),
    lathe({ name: 'polar interpolation off', pattern: /^(?:polar\s+(?:interpolation\s+)?off|cancel\s+polar)$/i, desc: 'Cancel XY to XC interpolation (G113)', convert: () => 'G113' }),
    lathe({ name: 'polar interpolation on', pattern: /^(?:polar\s+(?:interpolation\s+)?on)$/i, desc: 'XY to XC interpolation (G112, G17 plane)', convert: () => 'G17 G112' }),
  );
  SHORTCUTS.push(
    multi({ name: 'dwo off', pattern: /^(?:dwo\s+off|cancel\s+dwo|dynamic\s+work\s+offset\s+off)$/i, desc: 'Cancel Dynamic Work Offset (G255)', convert: () => 'G255' }),
    multi({ name: 'dwo on', pattern: /^(?:dwo\s+on|dynamic\s+work\s+offset\s+on)$/i, desc: 'Dynamic Work Offset on (G254, 3+1 / 3+2 only)', convert: () => 'G254' }),
    multi({ name: 'feature coordinate off', pattern: /^(?:cancel\s+feature\s+coordinate(?:\s+system)?|feature\s+coordinate(?:\s+system)?\s+off)$/i, desc: 'Cancel feature coordinate system (G269)', convert: () => 'G269' }),
    multi({ name: 'spindle normal to feature', pattern: /^(?:spindle\s+normal\s+to\s+feature(?:\s+coordinate)?|g253)$/i, desc: 'Spindle normal to feature coordinate system (G253, needs G268)', convert: () => 'G253' }),
    multi({ name: '4th axis brake on', pattern: /^(?:4th\s+axis\s+brake\s+on|brake\s+4th\s+axis)$/i, desc: '4th axis brake on (M10)', convert: () => 'M10' }),
    multi({ name: '4th axis brake off', pattern: /^(?:4th\s+axis\s+brake\s+off|release\s+4th\s+axis)$/i, desc: '4th axis brake off (M11)', convert: () => 'M11' }),
    multi({ name: '5th axis brake on', pattern: /^(?:5th\s+axis\s+brake\s+on|brake\s+5th\s+axis)$/i, desc: '5th axis brake on (M12)', convert: () => 'M12' }),
    multi({ name: '5th axis brake off', pattern: /^(?:5th\s+axis\s+brake\s+off|release\s+5th\s+axis)$/i, desc: '5th axis brake off (M13)', convert: () => 'M13' }),
    multi({ name: 'inverse time feed', pattern: /^(?:inverse\s+time(?:\s+feed)?)$/i, desc: 'Inverse time feed (G93, F on every move)', convert: () => 'G93' }),
  );
  NL_RULES.push(
    mill({ pattern: new RegExp('^smooth(?:ness)?\\s+(rough|medium|finish)(?:\\s+(?:corner|max|e)\\s*(' + NUM + '))?$', 'i'),
      convert: (m) => `G187 P${({ rough: 1, medium: 2, finish: 3 })[m[1].toLowerCase()]}${m[2] ? ' E' + fmtNum(m[2]) : ''}` }),
    mill({ pattern: new RegExp('^machine\\s+coords?\\s+' + COORDS('XYZ') + '$', 'i'), convert: (m) => `G53 G00 ${parseCoords(m[1])}` }),
    mill({ pattern: new RegExp('^mirror\\s+(?:image\\s+)?on\\s+' + COORDS('XYZ') + '$', 'i'), convert: (m) => `G101 ${parseCoords(m[1])}` }),
    mill({ pattern: /^mirror\s+(?:image\s+)?off$/i, convert: () => 'G100' }),
    lathe({ pattern: /^live\s+tool\s+(?:on|forward|cw)(?:\s+(?:at\s+)?(\d+)(?:\s*rpm)?)?$/i, convert: (m) => (m[1] ? `P${m[1]} M133` : 'M133') }),
    lathe({ pattern: /^live\s+tool\s+(?:reverse|ccw)(?:\s+(?:at\s+)?(\d+)(?:\s*rpm)?)?$/i, convert: (m) => (m[1] ? `P${m[1]} M134` : 'M134') }),
    lathe({ pattern: /^(?:sub|secondary)\s+spindle\s+(?:on|forward|cw)(?:\s+(?:at\s+)?(\d+)(?:\s*rpm)?)?$/i, convert: (m) => (m[1] ? `P${m[1]} M143` : 'M143') }),
    lathe({ pattern: /^(?:sub|secondary)\s+spindle\s+(?:reverse|ccw)(?:\s+(?:at\s+)?(\d+)(?:\s*rpm)?)?$/i, convert: (m) => (m[1] ? `P${m[1]} M144` : 'M144') }),
    lathe({ pattern: new RegExp('^(?:spindle\\s+sync|sync\\s+spindles)(?:\\s+(?:r|angle)?\\s*(-?' + NUM + '))?$', 'i'), convert: (m) => (m[1] ? `G199 R${fmtNum(m[1])}` : 'G199') }),
    lathe({ pattern: new RegExp('^(?:turning\\s+cycle|od\\s+turning\\s+cycle)\\s+' + LCO + '\\s*(?:at|feed|f)\\s*(' + NUM + ')$', 'i'), convert: (m) => `G90 ${parseCoords(m[1])} F${fmtNum(m[2])}` }),
    lathe({ pattern: new RegExp('^(?:threading\\s+cycle|thread\\s+cycle)\\s+' + LCO + '\\s*(?:pitch|lead|f)\\s*(' + NUM + ')$', 'i'), convert: (m) => `G92 ${parseCoords(m[1])} F${fmtNum(m[2])}` }),
    lathe({ pattern: new RegExp('^(?:facing\\s+cycle|end\\s+facing\\s+cycle)\\s+' + LCO + '\\s*(?:at|feed|f)\\s*(' + NUM + ')$', 'i'), convert: (m) => `G94 ${parseCoords(m[1])} F${fmtNum(m[2])}` }),
    lathe({ pattern: new RegExp('^multi(?:ple)?[\\s-]*pass\\s+thread(?:ing)?\\s+' + LCO + '\\s*K\\s*(' + NUM + ')\\s*D\\s*(' + NUM + ')\\s*(?:pitch|lead|f)\\s*(' + NUM + ')$', 'i'),
      convert: (m) => `G76 ${parseCoords(m[1])} K${fmtNum(m[2])} D${fmtNum(m[3])} F${fmtNum(m[4])}` }),
  );
  NL_RULES.push(
    multi({ pattern: /^tcpc\s+on\s+H(\d+)$/i, convert: (m) => `G234 H${m[1].padStart(2, '0')}` }),
    multi({ pattern: /^5[\s-]*axis\s+tool\s+length\s+(?:comp(?:ensation)?\s+)?H(\d+)$/i, convert: (m) => `G143 H${m[1].padStart(2, '0')}` }),
    multi({ pattern: new RegExp('^feature\\s+coordinate(?:\\s+system)?\\s+' + COORDS('XYZ') + '((?:[IJK]-?' + NUM + '\\s*)*)(?:Q(\\d{3}))?$', 'i'),
      convert: (m) => `G268 ${parseCoords(m[1])}${m[2].trim() ? ' ' + parseCoords(m[2]) : ''}${m[3] ? ' Q' + m[3] : ''}` }),
  );
  NL_SUGGESTIONS.push(
    { code: 'air blast on', desc: 'M73 on a mill, M12 on a lathe', type: 'shortcut' },
    { code: 'air blast off', desc: 'M74 on a mill, M13 on a lathe', type: 'shortcut' },
    ...[['tool air blast on', 'M73'], ['tool air blast off', 'M74'], ['air gun on', 'M83'], ['air gun off', 'M84'], ['door open', 'M80'], ['door close', 'M81'],
      ['exact stop mode', 'G61'], ['exact stop off', 'G64'], ['machine home z', 'G53 G00 Z0.'], ['smoothness cancel', 'G187']].map(([code, desc]) => mill({ code, desc, type: 'shortcut' })),
    mill({ code: 'smoothness finish', desc: 'G187 P3 (rough = P1, medium = P2)', type: 'nl' }),
    mill({ code: 'machine coords X# Y# Z#', desc: 'G53 G00 (rapid in machine coordinates)', type: 'nl' }),
    mill({ code: 'mirror on X0', desc: 'G101 X0. (mirror off = G100)', type: 'nl' }),
    mill({ code: 'mirror off', desc: 'G100', type: 'nl' }),
    multi({ code: 'tcpc on H##', desc: 'G234 H##', type: 'nl' }),
    multi({ code: 'feature coordinate X# Y# Z# I# J# K#', desc: 'G268', type: 'nl' }),
    multi({ code: '5 axis tool length H##', desc: 'G143 H##', type: 'nl' }),
    ...[['dwo on', 'G254'], ['dwo off', 'G255'], ['feature coordinate off', 'G269'], ['spindle normal to feature', 'G253 (needs G268)'], ['4th axis brake on', 'M10'], ['4th axis brake off', 'M11'],
      ['5th axis brake on', 'M12'], ['5th axis brake off', 'M13'], ['inverse time feed', 'G93']].map(([code, desc]) => multi({ code, desc, type: 'shortcut' })),
    ...[['door open', 'M85'], ['door close', 'M86'], ['chuck clamp', 'M10'], ['chuck unclamp', 'M11'], ['tailstock advance', 'M21'], ['tailstock retract', 'M22'], ['parts catcher on', 'M36'],
      ['parts catcher off', 'M37'], ['live tool stop', 'M135'], ['sub spindle swap', 'G14'], ['cancel spindle swap', 'G15'], ['sub spindle stop', 'M145'], ['sub chuck clamp', 'M110'],
      ['sub chuck unclamp', 'M111'], ['spindle sync off', 'G198'], ['radius mode', 'G171'], ['diameter mode', 'G172'], ['cancel radius diameter mode', 'G170'],
      ['polar interpolation on', 'G17 G112'], ['polar interpolation off', 'G113']].map(([code, desc]) => lathe({ code, desc, type: 'shortcut' })),
    lathe({ code: 'live tool on #### rpm', desc: 'P#### M133', type: 'nl' }),
    lathe({ code: 'live tool reverse #### rpm', desc: 'P#### M134', type: 'nl' }),
    lathe({ code: 'sub spindle on #### rpm', desc: 'P#### M143', type: 'nl' }),
    lathe({ code: 'sub spindle reverse #### rpm', desc: 'P#### M144', type: 'nl' }),
    lathe({ code: 'spindle sync R#', desc: 'G199 R# (G198 off)', type: 'nl' }),
    lathe({ code: 'turning cycle X# Z# at #', desc: 'G90 cycle', type: 'nl' }),
    lathe({ code: 'threading cycle X# Z# pitch #', desc: 'G92 cycle', type: 'nl' }),
    lathe({ code: 'facing cycle X# Z# at #', desc: 'G94 cycle', type: 'nl' }),
    lathe({ code: 'multipass thread X# Z# K# D# pitch #', desc: 'G76 cycle', type: 'nl' }),
  );


  // ---- G / M code tables per machine ----
  const byNumber = (o) => Object.fromEntries(Object.entries(o).sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true })));
  function gTable() {
    if (MACHINE.type === 'lathe') return byNumber(G_LATHE);
    const out = {};
    for (const [c, d] of Object.entries(G_MILL)) { if (MULTI_G.has(c) && !MACHINE.multi) continue; out[c] = d; }
    return byNumber(out);
  }
  function mTable() {
    if (MACHINE.type === 'lathe') return byNumber(M_LATHE);
    const out = {};
    for (const [c, d] of Object.entries(M_MILL)) { if (MULTI_M.has(c) && !MACHINE.multi) continue; out[c] = d; }
    return byNumber(out);
  }

  // ----------------------------------------------------------
  // CORE CONVERTER
  // ----------------------------------------------------------

  function tryConvertLine(rawLine, context = {}) {
    const trimmed = rawLine.trim();
    if (!trimmed) return null;
    if (/^\(/.test(trimmed)) return null;
    if (/^%/.test(trimmed)) return null;
    const hasNL = /[a-z]{3,}/.test(trimmed);
    if (!hasNL && /^[GMTNOFSXYZABCUVW][- \d]/.test(trimmed)) return null;

    for (const sc of SHORTCUTS) {
      if (!isActive(sc)) continue;
      const m = trimmed.match(sc.pattern);
      if (m) { const r = sc.convert(m, context); if (r != null && lettersOk(r) && outputOk(r)) return r; }
    }
    for (const rule of NL_RULES) {
      if (!isActive(rule)) continue;
      if (rule.skipIf && rule.skipIf[MACHINE.type] && rule.skipIf[MACHINE.type].test(trimmed)) continue;
      const m = trimmed.match(rule.pattern);
      if (m) { const r = rule.convert(m, context); if (r != null && lettersOk(r) && outputOk(r)) return r; }
    }
    return null;
  }

  // ----------------------------------------------------------
  // AUTOCOMPLETE & CHEAT SHEET HELPERS
  // ----------------------------------------------------------

  const TYPE_LABEL = { shortcut: 'SHORTCUT', nl: 'PHRASE', gcode: 'G-CODE', mcode: 'M-CODE' };

  function getAutocompleteSuggestions(prefix) {
    if (!prefix || prefix.length < 2) return [];
    const p = prefix.toLowerCase();
    const seen = new Set(), results = [];
    for (const s of NL_SUGGESTIONS) {
      if (!isActive(s)) continue;
      if (s.code.toLowerCase().includes(p) || s.desc.toLowerCase().includes(p)) {
        if (!seen.has(s.code)) { seen.add(s.code); results.push(s); }
      }
    }
    for (const [c, d] of Object.entries(gTable())) {
      if (c.toLowerCase().includes(p) || d.toLowerCase().includes(p)) {
        if (!seen.has(c)) { seen.add(c); results.push({ code: c, desc: d, type: 'gcode' }); }
      }
    }
    for (const [c, d] of Object.entries(mTable())) {
      if (c.toLowerCase().includes(p) || d.toLowerCase().includes(p)) {
        if (!seen.has(c)) { seen.add(c); results.push({ code: c, desc: d, type: 'mcode' }); }
      }
    }
    return results.slice(0, 16);
  }

  function getCheatSheetItems() {
    const items = [];
    const quickSetupPatterns = [
      /^safety line/i, /^safety line inch/i, /^safety line metric/i,
      /^program header/i, /^home z/i, /^home all/i, /^tool change block/i,
      /^end block/i, /^part zero/i, /^clear z/i, /^wcs block/i, /^sub block/i,
      /^probe block/i, /^optional stop/i, /^mist on/i, /^tsc on/i,
      /^air blast on/i, /^conveyor on/i, /^quick tool change T##/i
    ];
    for (const sc of SHORTCUTS) {
      if (!isActive(sc)) continue;
      if (sc.hidden) continue;   // (listed with its #### placeholder under the phrases)
      const isQuick = quickSetupPatterns.some(p => p.test(sc.name));
      items.push({ code: sc.name, desc: sc.desc, category: 'Shortcut', isQuickSetup: isQuick });
    }
    for (const s of NL_SUGGESTIONS) {
      if (!isActive(s)) continue;
      const isQuick = quickSetupPatterns.some(p => p.test(s.code));
      items.push({ code: s.code, desc: s.desc, category: 'Natural Language', isQuickSetup: isQuick });
    }
    for (const [code, desc] of Object.entries(gTable())) {
      items.push({ code, desc, category: 'G-Code', isQuickSetup: false });
    }
    for (const [code, desc] of Object.entries(mTable())) {
      items.push({ code, desc, category: 'M-Code', isQuickSetup: false });
    }
    items.sort((a, b) => {
      if (a.isQuickSetup !== b.isQuickSetup) return a.isQuickSetup ? -1 : 1;
      if (a.category !== b.category) return a.category.localeCompare(b.category);
      return a.code.localeCompare(b.code);
    });
    return items;
  }

  // ----------------------------------------------------------
  // PUBLIC API
  // ----------------------------------------------------------

  window.GcodeConverter = {
    detectUnits,
    applyUnitFormat,
    getLastMotionModal,
    tryConvertLine,
    getAutocompleteSuggestions,
    TYPE_LABEL,
    fmtNum,
    parseCoords,
    getCheatSheetItems,
    setMachine,
    getMachine,
    allowedAxisLetters,
  };

})();
