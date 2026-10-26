// Quick search on the Agent console: the agent types what happened ("accident", "stroke", "mother fell and broke her hip")
// or a product word ("oxygen", "wheelchair") and sees the rate-card products for it. Every product sits under at least
// one need below (checked in cloudflare/test/care-search.test.mjs). Codes ending in * match by prefix, so a new
// BED-..., O2-... or PHYSIO-... product joins its needs without a change here. Prices stay on the rate card.

export const NEEDS = [
  { label: 'Accident and injury',
    words: ['chot', 'gir gaye', 'gire', 'accident', 'accidents', 'injury', 'injuries', 'injured', 'trauma', 'fall', 'fell', 'fallen', 'hurt', 'mishap', 'collision', 'road accident', 'bike accident', 'car accident', 'slipped'],
    codes: ['XR-LIMB', 'XR-HOME', 'XR-CHEST', 'XR-ADDITIONAL', 'XR-PRINT', 'PHYSIO-ORTHO*', 'PHYSIO-HOME', 'WOUND-DRESSING*', 'NURSING-GENERAL*', 'NURSE-12H', 'NURS-HOME',
      'NURSING-IV*', 'WHEELCHAIR*', 'WALKER*', 'BED-MANUAL*', 'BED-MOTOR-3FN', 'BED-HOSP', 'AIR-MATTRESS*', 'CARETAKER*', 'ATTEND*', 'DVT-PUMP*', 'AMBULANCE',
      'LAB-CBC', 'GLOVES-BOX', 'VISIT-STD', 'VISIT-URG'] },
  { label: 'Fracture, bone and joint',
    words: ['haddi', 'tuta', 'tooti', 'tooti haddi', 'fracture', 'fractured', 'fractures', 'broken', 'broke', 'bone', 'bones', 'ortho', 'orthopaedic', 'orthopedic', 'plaster', 'cast', 'knee', 'hip', 'joint',
      'joint replacement', 'knee replacement', 'hip replacement', 'tkr', 'thr', 'ligament', 'spine', 'spinal', 'back pain', 'slip disc', 'disc', 'sprain', 'shoulder', 'arthritis'],
    codes: ['XR-LIMB', 'XR-HOME', 'XR-ADDITIONAL', 'XR-PRINT', 'PHYSIO-ORTHO*', 'PHYSIO-HOME', 'WALKER*', 'WHEELCHAIR*', 'BED-MANUAL*', 'BED-MOTOR-3FN', 'BED-HOSP',
      'DVT-PUMP*', 'CARETAKER*', 'ATTEND*', 'WOUND-DRESSING-STANDARD', 'NURSING-GENERAL*'] },
  { label: 'Wound, bedsore and burns',
    words: ['ghav', 'zakhm', 'jakham', 'wound', 'wounds', 'dressing', 'bedsore', 'bedsores', 'bed sore', 'pressure sore', 'sore', 'ulcer', 'burn', 'burns', 'stitches', 'suture', 'sutures', 'cut',
      'diabetic foot', 'gangrene', 'skin', 'rash'],
    codes: ['WOUND-DRESSING*', 'CAVILON-SP', 'MOIST-CREAM', 'GLOVES-BOX', 'AIR-MATTRESS*', 'AIRBED', 'TYNA-BED', 'NURSING-GENERAL*', 'NURS-HOME', 'NURSE-12H', 'BED-MOTOR*'] },
  { label: 'After surgery or hospital discharge',
    words: ['surgery', 'surgeries', 'operation', 'operated', 'post op', 'postop', 'post operative', 'discharge', 'discharged', 'after surgery', 'hospital discharge', 'recovery', 'recovering'],
    codes: ['NURSING-GENERAL*', 'NURS-HOME', 'NURSE-12H', 'NURSING-IV*', 'WOUND-DRESSING*', 'PICC-DRESSING*', 'PHYSIO-HOME', 'BED-MANUAL*', 'BED-MOTOR*', 'BED-HOSP',
      'CARETAKER*', 'ATTEND*', 'DVT-PUMP*', 'INFUSION-PUMP', 'LAB-CBC', 'LAB-KFT', 'VISIT-STD', 'DOCTOR-VISIT*', 'AMBULANCE', 'BP-MONITOR', 'THERMO-DIG', 'HOMECARE'] },
  { label: 'Stroke, paralysis and neuro',
    words: ['lakwa', 'lakva', 'stroke', 'paralysis', 'paralysed', 'paralyzed', 'paralytic', 'hemiplegia', 'brain', 'neuro', 'neurological', 'parkinson', 'parkinsons', 'coma', 'head injury',
      'brain haemorrhage', 'brain hemorrhage', 'seizure', 'seizures', 'fits', 'epilepsy', 'spinal cord', 'gbs', 'nerve', 'tremor'],
    codes: ['PHYSIO-NEURO', 'PHYSIO-HOME', 'BED-MOTOR*', 'BED-MANUAL-3FN', 'AIR-MATTRESS*', 'AIRBED', 'TYNA-BED', 'WHEELCHAIR*', 'NURSING-GENERAL*', 'NURSE-12H', 'NURS-HOME',
      'CARETAKER*', 'ATTEND*', 'ELDER-CARE', 'SUCTION*', 'FEED-SYR*', 'MOUTH-CHX', 'DVT-PUMP*', 'GLOVES-BOX', 'CAVILON-SP', 'MOIST-CREAM', 'ECG-12', 'LAB-LIPID'] },
  { label: 'Bedridden or cannot walk',
    words: ['bedridden', 'bed ridden', 'bed bound', 'immobile', 'cannot walk', 'cant walk', 'unable to walk', 'not walking', 'mobility', 'dependent', 'weak legs', 'lying in bed'],
    codes: ['BED-MANUAL*', 'BED-MOTOR*', 'BED-HOSP', 'AIR-MATTRESS*', 'AIRBED', 'TYNA-BED', 'WHEELCHAIR*', 'WALKER*', 'CARETAKER*', 'ATTEND*', 'ELDER-CARE', 'NURSING-GENERAL*',
      'NURS-HOME', 'CAVILON-SP', 'MOIST-CREAM', 'MOUTH-CHX', 'GLOVES-BOX', 'FEED-SYR*', 'DVT-PUMP*', 'PHYSIO-HOME'] },
  { label: 'Breathing and lungs',
    words: ['saans', 'sans', 'dum', 'breathing', 'breathless', 'breathlessness', 'short of breath', 'shortness of breath', 'sob', 'asthma', 'copd', 'lung', 'lungs', 'pneumonia', 'covid', 'oxygen', 'o2',
      'low oxygen', 'saturation', 'desaturation', 'spo2', 'tb', 'tuberculosis', 'ild', 'fibrosis', 'bronchitis', 'cough', 'phlegm', 'mucus', 'wheezing'],
    codes: ['O2-*', 'OXY-*', 'PORTABLE-O2-CONC', 'AIRVO-HFNC', 'HFNC', 'BMC-BIPAP', 'LUMIS-*', 'PHILIPS-A40-BIPAP', 'PHILIPS-AVAPS-BIPAP*', 'STELLAR-150', 'CPAP*', 'DREAMSTATION-CPAP',
      'SPO2-PROBE', 'SUCTION*', 'PHYSIO-PULMONARY', 'XR-CHEST', 'NURSING-CRITICAL*', 'VENT-HOME', '5-PARA-MONITOR*', 'MONITOR'] },
  { label: 'Sleep apnoea and snoring',
    words: ['sleep apnea', 'sleep apnoea', 'apnea', 'apnoea', 'osa', 'snoring', 'snore', 'cpap', 'bipap'],
    codes: ['CPAP*', 'DREAMSTATION-CPAP', 'BMC-BIPAP', 'LUMIS-*', 'PHILIPS-A40-BIPAP', 'PHILIPS-AVAPS-BIPAP*', 'STELLAR-150', 'SPO2-PROBE'] },
  { label: 'ICU, ventilator and critical care',
    words: ['icu', 'critical', 'critically', 'ventilator', 'ventilated', 'ventilation', 'tracheostomy', 'trach', 'tracheotomy', 'intubated', 'life support', 'intensive', 'hdu', 'serious'],
    codes: ['MINI-ICU', 'VENT-HOME', 'ASTRAL-*', 'PHILIPS-VENT*', 'STELLAR-150', 'BED-ICU*', '5-PARA-MONITOR*', 'MONITOR', 'SYRINGE-PUMP', 'INFUSION-PUMP', 'SUCTION*',
      'NURSING-ICU*', 'NURSING-CRITICAL*', 'DOCTOR-VISIT-INTENSIVIST', 'AIRVO-HFNC', 'HFNC', 'O2-*', 'OXY-*', 'SPO2-PROBE', 'AIR-MATTRESS*', 'TYNA-BED', 'FEED-SYR*',
      'MOUTH-CHX', 'GLOVES-BOX', 'TELEMONITORING*', 'AMBULANCE'] },
  { label: 'Heart',
    words: ['dil', 'heart', 'cardiac', 'cardio', 'chest pain', 'palpitation', 'palpitations', 'bypass', 'cabg', 'angioplasty', 'angiography', 'stent', 'heart attack', 'mi',
      'arrhythmia', 'heart failure', 'cardiomyopathy', 'pacemaker', 'irregular heartbeat', 'ecg', 'ekg'],
    codes: ['ECG-*', 'HOLTER-*', 'ABPM-*', 'PHYSIO-CARDIAC', '5-PARA-MONITOR*', 'MONITOR', 'BP-MONITOR', 'SPO2-PROBE', 'LAB-LIPID', 'TELEMONITORING*', 'OXY-CONC', 'O2-CONC*'] },
  { label: 'Blood pressure',
    words: ['bp', 'blood pressure', 'hypertension', 'high bp', 'low bp', 'hypotension', 'pressure'],
    codes: ['ABPM-*', 'BP-MONITOR', 'ECG-12', 'LAB-KFT', 'LAB-LIPID', 'TELEMONITORING*'] },
  { label: 'Fainting, dizziness and heart rhythm',
    words: ['faint', 'fainting', 'fainted', 'syncope', 'dizzy', 'dizziness', 'giddiness', 'blackout', 'collapse', 'collapsed', 'holter'],
    codes: ['HOLTER-*', 'ECG-*', 'ABPM-*', 'BP-MONITOR', 'LAB-CBC', 'VISIT-URG'] },
  { label: 'Diabetes',
    words: ['diabetes', 'diabetic', 'sugar', 'blood sugar', 'insulin', 'hba1c', 'glucose'],
    codes: ['LAB-HBA1C', 'LAB-KFT', 'LAB-LIPID', 'LAB-PANEL', 'WOUND-DRESSING-STANDARD', 'NURS-HOME', 'VISIT-STD'] },
  { label: 'Kidney',
    words: ['kidney', 'kidneys', 'renal', 'dialysis', 'creatinine', 'ckd', 'urea'],
    codes: ['LAB-KFT', 'LAB-CBC', 'NURSING-IV*', 'BP-MONITOR', 'NURS-HOME'] },
  { label: 'Liver',
    words: ['liver', 'jaundice', 'hepatitis', 'cirrhosis', 'albumin', 'fatty liver'],
    codes: ['LAB-LFT', 'LAB-CBC', 'PICC-DRESSING-ALBUMIN', 'NURSING-IV*'] },
  { label: 'Thyroid',
    words: ['thyroid', 'tsh', 'hypothyroid', 'hyperthyroid', 'goitre', 'goiter'],
    codes: ['LAB-THY'] },
  { label: 'Anaemia and bleeding',
    words: ['anaemia', 'anemia', 'haemoglobin', 'hemoglobin', 'hb', 'platelet', 'platelets', 'bleeding', 'blood loss', 'pale'],
    codes: ['LAB-CBC', 'NURSING-IV*'] },
  { label: 'Fever, infection and IV treatment',
    words: ['bukhar', 'bukhaar', 'fever', 'infection', 'infected', 'dengue', 'malaria', 'typhoid', 'antibiotic', 'antibiotics', 'iv', 'drip', 'drips', 'injection', 'injections', 'cannula',
      'sepsis', 'uti', 'viral', 'chikungunya', 'saline', 'fluids', 'dehydration', 'vomiting', 'diarrhoea', 'diarrhea'],
    codes: ['NURSING-IV*', 'LAB-CBC', 'THERMO-DIG', 'INFUSION-PUMP', 'NURS-HOME', 'NURSE-12H', 'VISIT-STD', 'VISIT-URG', 'XR-CHEST'] },
  { label: 'Cancer, chemotherapy and palliative care',
    words: ['cancer', 'chemo', 'chemotherapy', 'oncology', 'tumour', 'tumor', 'palliative', 'terminal', 'end of life', 'picc', 'port', 'radiation', 'carcinoma', 'metastasis'],
    codes: ['PICC-DRESSING*', 'NURSING-IV*', 'INFUSION-PUMP', 'SYRINGE-PUMP', 'NURSING-GENERAL*', 'NURSE-12H', 'BED-MOTOR*', 'AIR-MATTRESS*', 'O2-CONC*', 'OXY-CONC',
      'SUCTION*', 'FEED-SYR*', 'MOUTH-CHX', 'CARETAKER*', 'LAB-CBC', 'LAB-LFT', 'LAB-KFT'] },
  { label: 'Elderly care and dementia',
    words: ['buzurg', 'budhe', 'budhapa', 'elderly', 'elder', 'old', 'old age', 'senior', 'senior citizen', 'aged', 'dementia', 'alzheimer', 'alzheimers', 'memory loss', 'forgetful', 'frail', 'weakness',
      'geriatric', 'grandfather', 'grandmother', 'alone'],
    codes: ['ELDER-CARE', 'CARETAKER*', 'ATTEND*', 'LAB-PANEL', 'WALKER*', 'WHEELCHAIR*', 'BED-MANUAL*', 'AIR-MATTRESS*', 'BP-MONITOR', 'THERMO-DIG', 'TELEMONITORING*',
      'VISIT-STD', 'HOMECARE'] },
  { label: 'Caretaker or attendant at home',
    words: ['caretaker', 'care taker', 'attendant', 'aaya', 'aya', 'ayah', 'maid', 'helper', 'ward boy', 'wardboy', 'companion', 'babysit', 'sitter', 'bathing', 'bath', 'help at home'],
    codes: ['CARETAKER*', 'ATTEND*', 'ELDER-CARE', 'GLOVES-BOX'] },
  { label: 'Nurse at home',
    words: ['nurse', 'nurses', 'nursing', 'sister', 'gnm', 'anm', 'staff nurse', 'injection at home'],
    codes: ['NURSING-*', 'NURSE-12H', 'NURS-HOME', 'PICC-DRESSING*', 'WOUND-DRESSING*'] },
  { label: 'Physiotherapy and rehabilitation',
    words: ['physio', 'physiotherapy', 'physiotherapist', 'exercise', 'exercises', 'rehab', 'rehabilitation', 'therapy', 'stiffness', 'walking practice'],
    codes: ['PHYSIO-*', 'WALKER*'] },
  { label: 'Tube feeding and swallowing',
    words: ['ryles', 'ryle', 'rt feed', 'rt feeding', 'peg', 'tube feeding', 'feeding tube', 'feeding', 'nasogastric', 'ng tube', 'swallowing', 'dysphagia', 'cannot eat'],
    codes: ['FEED-SYR*', 'MOUTH-CHX', 'NURSING-GENERAL*', 'NURS-HOME', 'SUCTION*', 'GLOVES-BOX'] },
  { label: 'Toilet, hygiene and incontinence',
    words: ['commode', 'toilet', 'incontinence', 'incontinent', 'diaper', 'diapers', 'urine', 'catheter', 'hygiene', 'oral care', 'mouth care'],
    codes: ['WHEELCHAIR-COMMODE', 'CAVILON-SP', 'MOIST-CREAM', 'GLOVES-BOX', 'MOUTH-CHX', 'CARETAKER*', 'NURS-HOME'] },
  { label: 'Blood clot and leg swelling',
    words: ['dvt', 'clot', 'clots', 'thrombosis', 'leg swelling', 'swelling', 'swollen', 'oedema', 'edema'],
    codes: ['DVT-PUMP*', 'PHYSIO-HOME'] },
  { label: 'Health check-up and blood tests',
    words: ['checkup', 'check up', 'health check', 'blood test', 'blood tests', 'test', 'tests', 'routine test', 'annual', 'screening', 'sample', 'lab', 'pathology',
      'cholesterol', 'lipid', 'cbc', 'lft', 'kft', 'report'],
    codes: ['LAB-*', 'ECG-12', 'XR-CHEST', 'VISIT-STD'] },
  { label: 'X-ray at home',
    words: ['xray', 'x ray', 'radiology', 'scan', 'film'],
    codes: ['XR-*'] },
  { label: 'Remote monitoring and vitals',
    words: ['monitoring', 'monitor', 'remote', 'telemonitoring', 'vitals', 'tele', 'watch', 'track'],
    codes: ['TELEMONITORING*', '5-PARA-MONITOR*', 'MONITOR', 'SPO2-PROBE', 'BP-MONITOR', 'ABPM-*', 'HOLTER-*', 'THERMO-DIG'] },
  { label: 'Doctor visit',
    words: ['doctor', 'doctors', 'physician', 'consultation', 'consult', 'intensivist', 'specialist', 'dr'],
    codes: ['DOCTOR-VISIT*', 'VISIT-STD', 'ECG-HOME-INTERP', 'ECG-HOME-URGENT'] },
  { label: 'Emergency and hospital transfer',
    words: ['emergency', 'urgent', 'urgently', 'immediately', 'transfer', 'shift to hospital', 'admit', 'admission', 'ambulance', 'unconscious', 'serious'],
    codes: ['AMBULANCE', 'VISIT-URG', 'ECG-HOME-URGENT', 'O2-CYL*', 'OXY-CYL', 'DOCTOR-VISIT*'] },
];

const STOP = new Set(['a', 'an', 'and', 'or', 'the', 'of', 'for', 'to', 'in', 'on', 'at', 'is', 'was', 'has', 'have', 'had', 'with', 'by', 'from', 'my', 'his', 'her',
  'their', 'our', 'he', 'she', 'they', 'it', 'patient', 'home', 'need', 'needs', 'needed', 'want', 'wants', 'some', 'care', 'service', 'services', 'please', 'also',
  'mother', 'father', 'mom', 'dad', 'son', 'daughter', 'wife', 'husband', 'sir', 'madam', 'got', 'get', 'very', 'since', 'days', 'day', 'after', 'needing']);

// lower case, letters and digits only, single spaces: "Post-op (knee)" -> "post op knee"
export const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export const codeMatches = (pattern, code) => {
  const c = String(code || '').toUpperCase();
  return pattern.endsWith('*') ? c.startsWith(pattern.slice(0, -1)) : c === pattern;
};
export const needsOf = (code) => NEEDS.filter((n) => n.codes.some((p) => codeMatches(p, code)));

// does one typed word hit a need word? Short words ("bp", "iv", "o2") must be exact; longer ones also match while typing ("acci")
const wordHit = (token, word) => token === word || (token.length >= 3 && word.startsWith(token)) || (word.length >= 4 && token.startsWith(word));

// needs named by what was typed: phrases ("chest pain") against the whole text, single words against each typed word
export function needsFor(query) {
  const text = ` ${norm(query)} `;
  const tokens = norm(query).split(' ').filter((t) => t && !STOP.has(t));
  if (!tokens.length) return [];
  return NEEDS.filter((n) => n.words.some((w) => (w.includes(' ') ? text.includes(` ${w} `) || (tokens.length === 1 && w.startsWith(tokens[0]) && tokens[0].length >= 3) : tokens.some((t) => wordHit(t, w)))));
}

// products for the typed text, best first: [{ service, needs: [labels], direct }]
// direct = the product's own name, code or category matched a typed word; needs = the conditions that brought it in
export function searchProducts(query, services, categoryLabel = (c) => c) {
  const tokens = norm(query).split(' ').filter((t) => t && !STOP.has(t) && (t.length >= 2 || /\d/.test(t)));
  if (!tokens.length) return { needs: [], results: [] };
  const needs = needsFor(query);
  const results = [];
  for (const s of services || []) {
    const hay = ` ${norm(`${s.name} ${s.code} ${String(s.code || '').replace(/-/g, ' ')} ${categoryLabel(s.category)} ${s.category}`)}`;
    const direct = tokens.filter((t) => hay.includes(` ${t}`)).length;
    const hit = needs.filter((n) => n.codes.some((p) => codeMatches(p, s.code)));
    const score = direct * 3 + hit.length * 2;
    if (score > 0) results.push({ service: s, needs: hit.map((n) => n.label), direct: direct > 0, score });
  }
  results.sort((a, b) => b.score - a.score || String(a.service.name).localeCompare(String(b.service.name)));
  return { needs: needs.map((n) => n.label), results };
}
