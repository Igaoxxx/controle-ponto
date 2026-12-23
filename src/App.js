import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { supabase } from './supabaseClient';
import { Plus, Trash2, Calendar, Save, Edit2, X, Target, RefreshCw, CheckCircle, Moon, Sun, Clock, Menu, Home, FileText, Download, ChevronLeft, Utensils, Info, LogOut, Eraser, Calculator, ChevronRight, Minus, ClipboardList } from 'lucide-react';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';

// ─── CLT §58 §1º: tolerância de 5 minutos por marcação (máx 10min/dia) ────────
// Se a diferença entre o horário marcado e o horário padrão for ≤ 5min, ela é
// desprezada — nem descontada, nem acrescentada.
// Aqui aplicamos isso ao cálculo de horas trabalhadas:
// - Entrada adiantada em até 5min → considera a hora exata contratada (não conta extra)
// - Saída antecipada em até 5min → considera a hora exata contratada (não desconta)
// - Saída atrasada em até 5min → considera a hora exata contratada (não conta extra)
const applyTolerance = (timeStr, referenceMinutes, toleranceMinutes = 5) => {
  if (!timeStr || referenceMinutes == null) return null;
  const [h, m] = timeStr.split(':').map(Number);
  const actual = h * 60 + m;
  const diff = actual - referenceMinutes;
  if (Math.abs(diff) <= toleranceMinutes) return referenceMinutes; // dentro da tolerância
  return actual; // fora da tolerância → usa o horário real
};

// ─── Feriados nacionais (Brasil) ───────────────────────────────────────────
// Calcula o domingo de Páscoa de um ano (algoritmo de Meeus/Jones/Butcher),
// usado para derivar a Sexta-feira Santa, que é feriado nacional móvel.
const getEasterSunday = (year) => {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(year, month - 1, day);
};

const toISODate = (date) => {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

// Feriados nacionais fixados em lei federal. Não inclui pontos facultativos
// como Carnaval e Corpus Christi, que não são feriados obrigatórios em todo
// o país (variam por decreto/município).
const getBrazilianHolidays = (year) => {
  const fixed = [
    `${year}-01-01`, // Confraternização Universal
    `${year}-04-21`, // Tiradentes
    `${year}-05-01`, // Dia do Trabalho
    `${year}-09-07`, // Independência do Brasil
    `${year}-10-12`, // Nossa Senhora Aparecida
    `${year}-11-02`, // Finados
    `${year}-11-15`, // Proclamação da República
    `${year}-12-25`, // Natal
  ];
  if (year >= 2024) fixed.push(`${year}-11-20`); // Consciência Negra (Lei 14.759/2023)

  const easter = getEasterSunday(year);
  const goodFriday = new Date(easter);
  goodFriday.setDate(easter.getDate() - 2);
  fixed.push(toISODate(goodFriday)); // Sexta-feira Santa

  return new Set(fixed);
};

const holidayCache = {};
const isNationalHoliday = (dateStr) => {
  if (!dateStr) return false;
  const year = parseInt(dateStr.slice(0, 4), 10);
  if (!holidayCache[year]) holidayCache[year] = getBrazilianHolidays(year);
  return holidayCache[year].has(dateStr);
};

// Data em que a jornada de 40h semanais passou a valer (dia 08/10/2026 e
// anteriores seguem a regra antiga de 44h). O "Saldo Acumulado" também só
// soma horas extras/déficit a partir desta data — registros anteriores
// (lançados sob a jornada antiga) não entram nessa conta.
const WORK_SCHEDULE_40H_START_DATE = '2026-10-09';

// 24/12 (véspera de Natal) é jornada reduzida de 5h sem intervalo de almoço,
// todos os anos — a regra vale pelo dia/mês, não pelo ano.
const isChristmasEve = (dateStr) => dateStr.slice(5) === '12-24';

// Horas esperadas para uma data: 0 em fim de semana e feriado nacional; 5h
// na véspera de Natal (24/12, sem almoço); nos demais dias úteis, segue a
// regra vigente na própria data: 8h fixas a partir de
// WORK_SCHEDULE_40H_START_DATE (jornada de 40h semanais), ou 9h de segunda a
// quinta e 8h na sexta antes disso (jornada antiga de 44h).
const getExpectedHoursForDay = (dateStr) => {
  const day = new Date(dateStr + 'T12:00:00').getDay();
  if (day === 0 || day === 6 || isNationalHoliday(dateStr)) return 0;
  if (isChristmasEve(dateStr)) return 5;
  if (dateStr < WORK_SCHEDULE_40H_START_DATE) return day === 5 ? 8 : 9;
  return 8;
};

// Registros lançados antes da virada de código acima ficaram com
// expectedHours/overtime calculados pela jornada antiga (9h seg-qui, 8h
// sexta), mesmo sendo de dias já dentro da jornada nova de 8h fixas. Corrige
// isso recalculando a hora esperada e o saldo de cada registro >= 09/10/2026
// com a regra atual — registros anteriores a essa data ficam como estavam.
const normalizeEntry = (e) => {
  if (e.date < WORK_SCHEDULE_40H_START_DATE) return e;
  const expectedHours = getExpectedHoursForDay(e.date);
  if (e.expectedHours === expectedHours) return e;
  return { ...e, expectedHours, overtime: (e.workedHours || 0) - expectedHours };
};

const TimesheetControl = () => {
  const [entries, setEntries] = useState([]);
  const [currentEntry, setCurrentEntry] = useState({
    date: new Date().toISOString().split('T')[0],
    entry: '',
    lunchOut: '',
    lunchIn: '',
    exit: '',
    isHalfDay: false,
    isAbsence: false,
    isDayOff: false
  });
  const [suggestedExit, setSuggestedExit] = useState({ exact: '', settle: '' });
  const [editingIndex, setEditingIndex] = useState(null);
  const [hoursGoal, setHoursGoal] = useState({ total: 0, deadline: '', hoursPaid: 0 });
  const [darkMode, setDarkMode] = useState(true);
  const [activityReportsEnabled, setActivityReportsEnabled] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [currentPage, setCurrentPage] = useState('home');
  const [reportMonth, setReportMonth] = useState(new Date().toISOString().slice(0, 7));
  const [reportSearch, setReportSearch] = useState('');
  const isInitialLoad = useRef(true);
  const formRef = useRef(null);

  useEffect(() => {
    if (editingIndex !== null) {
      formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [editingIndex]);

  useEffect(() => {
    const handleEscape = (e) => {
      if (e.key !== 'Escape') return;
      setCalculatorOpen(false);
      setSidebarOpen(false);
    };
    window.addEventListener('keydown', handleEscape);
    return () => window.removeEventListener('keydown', handleEscape);
  }, []);

  const [calculatorOpen, setCalculatorOpen] = useState(false);
  const [calcTab, setCalcTab] = useState('sum'); // 'sum' | 'diff' | 'multiply'
  const [calcRows, setCalcRows] = useState([{ hours: '', minutes: '', op: '+' }, { hours: '', minutes: '', op: '+' }]);
  const [diffStart, setDiffStart] = useState('');
  const [diffEnd, setDiffEnd] = useState('');
  const [multiplyTime, setMultiplyTime] = useState('');
  const [multiplyFactor, setMultiplyFactor] = useState('');

  const [session, setSession] = useState(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [authMode, setAuthMode] = useState('signin'); // 'signin' | 'signup'
  const [authName, setAuthName] = useState('');
  const [authEmail, setAuthEmail] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authError, setAuthError] = useState('');
  const [authSubmitting, setAuthSubmitting] = useState(false);

  const [cloudDataLoaded, setCloudDataLoaded] = useState(false);
  const [localBackup, setLocalBackup] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [loadRetryCount, setLoadRetryCount] = useState(0);
  const [showBackupReminder, setShowBackupReminder] = useState(false);

  // Detecta registros salvos localmente (versão anterior à sincronização com o Supabase)
  useEffect(() => {
    if (localStorage.getItem('supabase_migration_done')) return;
    try {
      const savedEntries = localStorage.getItem('timesheet_entries');
      const parsedEntries = savedEntries ? JSON.parse(savedEntries) : [];
      if (Array.isArray(parsedEntries) && parsedEntries.length > 0) {
        const savedGoal = localStorage.getItem('hours_goal');
        setLocalBackup({
          entries: parsedEntries,
          hoursGoal: savedGoal ? JSON.parse(savedGoal) : null,
        });
      } else {
        localStorage.setItem('supabase_migration_done', '1');
      }
    } catch (e) {
      console.error('Erro ao ler registros locais', e);
    }
  }, []);

  // Lembrete mensal para baixar um backup dos registros (o banco não tem backup automático no plano gratuito)
  useEffect(() => {
    if (!cloudDataLoaded || !session || entries.length === 0) return;
    const reminderKey = `backup_reminder_${session.user.id}`;
    const currentMonth = new Date().toISOString().slice(0, 7);
    if (localStorage.getItem(reminderKey) !== currentMonth) setShowBackupReminder(true);
  }, [cloudDataLoaded, session, entries.length]);

  useEffect(() => {
    supabase.auth.getSession().then(({ data: { session } }) => {
      setSession(session);
      setAuthLoading(false);
    });
    const { data: listener } = supabase.auth.onAuthStateChange((_event, newSession) => {
      setSession(newSession);
    });
    return () => listener.subscription.unsubscribe();
  }, []);

  useEffect(() => {
    if (!session) return;
    isInitialLoad.current = true;
    setCloudDataLoaded(false);
    const loadData = async () => {
      const { data, error } = await supabase
        .from('timesheet_data')
        .select('entries, hours_goal, dark_mode, activity_reports_enabled')
        .eq('user_id', session.user.id)
        .maybeSingle();
      if (error) {
        console.error('Erro ao carregar dados', error);
        // Não libera o salvamento automático quando a leitura falhou — salvar
        // agora gravaria o estado local (ainda vazio/desatualizado) por cima
        // dos dados reais no banco. Mantém isInitialLoad travado até uma
        // leitura bem-sucedida.
        setLoadError(error.message || 'Erro desconhecido ao carregar seus dados.');
        setCloudDataLoaded(true);
        return;
      }
      if (data) {
        if (data.entries) setEntries(data.entries.map(normalizeEntry));
        if (data.hours_goal) setHoursGoal(data.hours_goal);
        if (data.dark_mode !== null) setDarkMode(data.dark_mode);
        setActivityReportsEnabled(!!data.activity_reports_enabled);
      }
      setLoadError(null);
      isInitialLoad.current = false;
      setCloudDataLoaded(true);
    };
    loadData();
  }, [session, loadRetryCount]);

  useEffect(() => {
    if (isInitialLoad.current || !session) return;
    const saveData = async () => {
      const { error } = await supabase.from('timesheet_data').upsert({
        user_id: session.user.id,
        entries,
        hours_goal: hoursGoal,
        dark_mode: darkMode,
        activity_reports_enabled: activityReportsEnabled,
        updated_at: new Date().toISOString(),
      });
      if (error) console.error('Erro ao salvar dados', error);
    };
    saveData();
  }, [entries, hoursGoal, darkMode, activityReportsEnabled, session]);

  // ── Relatório de Atividades (recurso opcional, por usuário) ────────────────
  const [activityMonth, setActivityMonth] = useState(new Date().toISOString().slice(0, 7));
  const [activityOsNumber, setActivityOsNumber] = useState('');
  const [activitySeiProcess, setActivitySeiProcess] = useState('');
  const [activitySubjects, setActivitySubjects] = useState([]);
  const [activityDailyEntries, setActivityDailyEntries] = useState([]);
  const [newSubjectInput, setNewSubjectInput] = useState('');
  const isActivityInitialLoad = useRef(true);

  useEffect(() => {
    if (!session || !activityReportsEnabled) return;
    isActivityInitialLoad.current = true;
    const loadActivity = async () => {
      const { data, error } = await supabase
        .from('activity_reports')
        .select('os_number, sei_process, subjects, daily_entries')
        .eq('user_id', session.user.id)
        .eq('month', activityMonth)
        .maybeSingle();
      if (error) console.error('Erro ao carregar relatório de atividades', error);
      setActivityOsNumber(data?.os_number || '');
      setActivitySeiProcess(data?.sei_process || '');
      setActivitySubjects(data?.subjects || []);
      setActivityDailyEntries(data?.daily_entries || []);
      isActivityInitialLoad.current = false;
    };
    loadActivity();
  }, [session, activityReportsEnabled, activityMonth]);

  useEffect(() => {
    if (isActivityInitialLoad.current || !session || !activityReportsEnabled) return;
    const saveActivity = async () => {
      const { error } = await supabase.from('activity_reports').upsert({
        user_id: session.user.id,
        month: activityMonth,
        os_number: activityOsNumber,
        sei_process: activitySeiProcess,
        subjects: activitySubjects,
        daily_entries: activityDailyEntries,
        updated_at: new Date().toISOString(),
      });
      if (error) console.error('Erro ao salvar relatório de atividades', error);
    };
    saveActivity();
  }, [activityOsNumber, activitySeiProcess, activitySubjects, activityDailyEntries, session, activityReportsEnabled, activityMonth]);

  const activitySubjectCounts = useMemo(() => {
    const counts = {};
    activitySubjects.forEach(s => { counts[s] = 0; });
    activityDailyEntries.forEach(e => {
      if (e.subject && counts[e.subject] !== undefined) counts[e.subject] += 1;
    });
    return counts;
  }, [activitySubjects, activityDailyEntries]);

  const getActivityEntry = (day, period) =>
    activityDailyEntries.find(e => e.day === day && e.period === period) || { startTime: '', endTime: '', subject: '', description: '' };

  const updateActivityEntry = (day, period, field, value) => {
    setActivityDailyEntries(prev => {
      const idx = prev.findIndex(e => e.day === day && e.period === period);
      if (idx === -1) {
        return [...prev, { day, period, startTime: '', endTime: '', subject: '', description: '', [field]: value }];
      }
      const updated = [...prev];
      updated[idx] = { ...updated[idx], [field]: value };
      return updated;
    });
  };

  const addActivitySubject = () => {
    const name = newSubjectInput.trim();
    if (!name || activitySubjects.includes(name)) return;
    setActivitySubjects(prev => [...prev, name]);
    setNewSubjectInput('');
  };

  const removeActivitySubject = (name) => {
    setActivitySubjects(prev => prev.filter(s => s !== name));
    setActivityDailyEntries(prev => prev.map(e => e.subject === name ? { ...e, subject: '' } : e));
  };

  const getDaysInActivityMonth = (monthStr) => {
    const [y, m] = monthStr.split('-').map(Number);
    return new Date(y, m, 0).getDate();
  };

  const activityMonthLabel = useMemo(() => {
    const [y, m] = activityMonth.split('-').map(Number);
    return new Date(y, m - 1, 1).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });
  }, [activityMonth]);

  const formatHoursMinutes = (h) => {
    if (h === 0) return '0h00m';
    const abs = Math.abs(h);
    const hours = Math.floor(abs);
    const mins = Math.round((abs - hours) * 60);
    return `${h < 0 ? '-' : ''}${hours}h${mins.toString().padStart(2, '0')}m`;
  };

  // ── Calculadora de horários (soma/subtração e diferença) ───────────────────
  const timeToMinutes = (t) => {
    if (!t) return 0;
    const [h, m] = t.split(':').map(Number);
    return h * 60 + m;
  };

  const formatSignedMinutes = (totalMinutes) => {
    const neg = totalMinutes < 0;
    const abs = Math.abs(totalMinutes);
    const h = Math.floor(abs / 60);
    const m = abs % 60;
    return `${neg ? '-' : ''}${h}h${String(m).padStart(2, '0')}m`;
  };

  const calcRowToMinutes = (row) => (parseInt(row.hours, 10) || 0) * 60 + (parseInt(row.minutes, 10) || 0);

  const calcSumMinutes = useMemo(() => {
    return calcRows.reduce((acc, row, i) => {
      const mins = calcRowToMinutes(row);
      if (i === 0) return mins;
      return row.op === '-' ? acc - mins : acc + mins;
    }, 0);
  }, [calcRows]);

  const addCalcRow = () => setCalcRows([...calcRows, { hours: '', minutes: '', op: '+' }]);
  const removeCalcRow = (i) => setCalcRows(calcRows.filter((_, idx) => idx !== i));
  const updateCalcRow = (i, field, value) => setCalcRows(calcRows.map((r, idx) => idx === i ? { ...r, [field]: value } : r));
  const resetCalcRows = () => setCalcRows([{ hours: '', minutes: '', op: '+' }, { hours: '', minutes: '', op: '+' }]);

  const calcDiffMinutes = useMemo(() => {
    if (!diffStart || !diffEnd) return null;
    let diff = timeToMinutes(diffEnd) - timeToMinutes(diffStart);
    if (diff < 0) diff += 1440; // assume que passou da meia-noite
    return diff;
  }, [diffStart, diffEnd]);

  const calcMultiplyMinutes = useMemo(() => {
    if (!multiplyTime || multiplyFactor === '') return null;
    const factor = parseFloat(multiplyFactor);
    if (isNaN(factor)) return null;
    return Math.round(timeToMinutes(multiplyTime) * factor);
  }, [multiplyTime, multiplyFactor]);

  const getDayOfWeek = (d) => {
    const days = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
    return days[new Date(d + 'T12:00:00').getDay()];
  };

  // Horário padrão esperado por dia da semana (em minutos desde meia-noite)
  // Jornada de 40h semanais: 8h por dia útil.
  // Para a tolerância CLT precisamos do horário "nominal" de entrada/saída.
  // Como o app não tem horário contratado fixo, usamos a própria marcação como
  // referência — mas descontamos variações ≤5min nas bordas de almoço.
  const calculateHours = (entry, lunchOut, lunchIn, exit, dateStr) => {
    if (!entry || !exit) return 0;

    const toMin = (t) => {
      const [h, m] = t.split(':').map(Number);
      return h * 60 + m;
    };

    const entryMin = toMin(entry);
    const exitMin = toMin(exit);
    // 24/12: jornada reduzida de 5h sem intervalo de almoço — não desconta 1h.
    const noLunchDay = isChristmasEve(dateStr);

    let totalMinutes = 0;

    if (lunchOut && lunchIn) {
      const lunchOutMin = toMin(lunchOut);
      const lunchInMin = toMin(lunchIn);

      // Tolerância CLT nas bordas de almoço (5 min)
      // Se o funcionário voltou até 5min antes/depois → arredonda para o horário nominal
      const adjLunchOut = applyTolerance(lunchOut, lunchOutMin); // sem referência externa — usa bruto
      const adjLunchIn = applyTolerance(lunchIn, lunchInMin);

      // Manhã
      totalMinutes += adjLunchOut - entryMin;
      // Tarde
      totalMinutes += exitMin - adjLunchIn;
    } else {
      let rawMinutes = exitMin - entryMin;
      if (rawMinutes < 0) rawMinutes += 1440;
      // Sem almoço registrado → desconta 1h automática, exceto no dia sem almoço
      totalMinutes = noLunchDay ? rawMinutes : rawMinutes - 60;
    }

    // Tolerância CLT na entrada e saída:
    // Determina o horário "esperado" com base na jornada diária (8h, de uma
    // semana de 40h — ou 5h sem almoço na véspera de Natal), usando a
    // própria entrada como âncora.
    const expectedWorkHours = noLunchDay ? 5 : 8;
    const lunchDuration = (lunchOut && lunchIn)
      ? (toMin(lunchIn) - toMin(lunchOut))
      : (noLunchDay ? 0 : 60);
    // Horário nominal de saída
    const nominalExit = entryMin + (expectedWorkHours * 60) + lunchDuration;

    // Aplica tolerância na saída: se saiu até 5min antes ou depois do nominal
    const adjExitMin = applyTolerance(exit, nominalExit);
    if (adjExitMin !== null && adjExitMin !== exitMin) {
      // Recalcula a diferença que a tolerância gera
      const diff = adjExitMin - exitMin;
      totalMinutes += diff;
    }

    return Math.max(0, totalMinutes / 60);
  };

  const formatClockFromMinutes = (totalMin) => {
    const norm = ((Math.round(totalMin) % 1440) + 1440) % 1440;
    const outH = Math.floor(norm / 60);
    const outM = norm % 60;
    return `${String(outH).padStart(2, '0')}:${String(outM).padStart(2, '0')}`;
  };

  const handleSuggestedExit = (entry, date) => {
    if (!entry) { setSuggestedExit({ exact: '', settle: '' }); return; }
    const [h, m] = entry.split(':').map(Number);
    const needed = getExpectedHoursForDay(date);
    const lunchMin = isChristmasEve(date) ? 0 : 60; // 24/12 não tem intervalo de almoço
    const exactMin = (h * 60 + m) + (needed * 60) + lunchMin;

    // Saldo acumulado até agora (sem contar o registro de hoje, que ainda não
    // foi lançado): positivo = crédito de horas extras, negativo = débito.
    const overtimeMin = Math.round((summary.overtime || 0) * 60);
    const settleMin = exactMin - overtimeMin;

    setSuggestedExit({
      exact: formatClockFromMinutes(exactMin),
      settle: overtimeMin !== 0 ? formatClockFromMinutes(settleMin) : '',
    });
  };

  const addEntry = () => {
    if (!currentEntry.date) { alert('Selecione uma data'); return; }

    // Day-off não é cobrado: nem horas trabalhadas, nem horas esperadas.
    const expected = currentEntry.isDayOff ? 0 : getExpectedHoursForDay(currentEntry.date);

    let worked = 0;
    if (!currentEntry.isAbsence && !currentEntry.isDayOff && currentEntry.entry && currentEntry.exit) {
      worked = calculateHours(
        currentEntry.entry,
        currentEntry.lunchOut,
        currentEntry.lunchIn,
        currentEntry.exit,
        currentEntry.date
      );
      if (currentEntry.isHalfDay) worked = worked / 2;
    }

    const newEntry = {
      ...currentEntry,
      dayOfWeek: getDayOfWeek(currentEntry.date),
      workedHours: worked,
      expectedHours: expected,
      overtime: worked - expected
    };

    const existingIndex = entries.findIndex(e => e.date === currentEntry.date);

    if (existingIndex !== -1 && editingIndex === null) {
      if (window.confirm(`Já existe um registro para ${new Date(currentEntry.date + 'T12:00:00').toLocaleDateString('pt-BR')}. Deseja substituir?`)) {
        const updated = [...entries];
        updated[existingIndex] = newEntry;
        updated.sort((a, b) => new Date(b.date) - new Date(a.date));
        setEntries(updated);
      } else return;
    } else {
      let updated = [...entries];
      if (editingIndex !== null) {
        updated[editingIndex] = newEntry;
        setEditingIndex(null);
      } else {
        updated.push(newEntry);
      }
      updated.sort((a, b) => new Date(b.date) - new Date(a.date));
      setEntries(updated);
    }

    setCurrentEntry({
      date: new Date().toISOString().split('T')[0],
      entry: '', lunchOut: '', lunchIn: '', exit: '',
      isHalfDay: false, isAbsence: false, isDayOff: false
    });
    setSuggestedExit({ exact: '', settle: '' });
  };

  const deleteEntry = (i) => {
    if (window.confirm('Deseja excluir?')) {
      const updated = [...entries];
      updated.splice(i, 1);
      setEntries(updated);
    }
  };

  const getWeekDates = useCallback((date = new Date()) => {
    const currentDate = new Date(date);
    currentDate.setHours(12, 0, 0, 0);

    const dayOfWeek = currentDate.getDay();

    const monday = new Date(currentDate);
    monday.setDate(currentDate.getDate() - (dayOfWeek === 0 ? 6 : dayOfWeek - 1));
    monday.setHours(0, 0, 0, 0);

    const friday = new Date(monday);
    friday.setDate(monday.getDate() + 4);
    friday.setHours(23, 59, 59, 999);

    return { monday, friday };
  }, []);

  const getCurrentWeekDates = useCallback(() => {
    return getWeekDates(new Date());
  }, [getWeekDates]);

  const getPreviousWeekDates = useCallback(() => {
    const previousWeek = new Date();
    previousWeek.setDate(previousWeek.getDate() - 7);
    return getWeekDates(previousWeek);
  }, [getWeekDates]);

  // ── Registros do mês atual ────────────────────────────────────────────────
  const currentMonthEntries = useMemo(() => {
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth(); // 0-indexed
    return entries
      .filter(e => {
        const d = new Date(e.date + 'T12:00:00');
        return d.getFullYear() === year && d.getMonth() === month;
      })
      .sort((a, b) => new Date(b.date) - new Date(a.date));
  }, [entries]);

  const sortedEntries = useMemo(() => {
    return [...entries].sort((a, b) => new Date(b.date) - new Date(a.date));
  }, [entries]);

  const filteredReportEntries = useMemo(() => {
    const q = reportSearch.trim().toLowerCase();
    if (!q) return sortedEntries;
    return sortedEntries.filter(e => {
      const formatted = new Date(e.date + 'T12:00:00').toLocaleDateString('pt-BR');
      return e.date.includes(q) || formatted.toLowerCase().includes(q) || (e.dayOfWeek || '').toLowerCase().includes(q);
    });
  }, [sortedEntries, reportSearch]);

  const summary = useMemo(() => {
    const totals = entries.reduce((acc, e) => ({
      worked: acc.worked + e.workedHours,
      overtime: acc.overtime + (e.date >= WORK_SCHEDULE_40H_START_DATE ? e.overtime : 0)
    }), { worked: 0, overtime: 0 });

    const autoCompensated = Math.max(0, totals.overtime);

    const getWeekExpectedHours = (monday) => {
      let total = 0;
      for (let i = 0; i < 5; i++) {
        const d = new Date(monday);
        d.setDate(monday.getDate() + i);
        total += getExpectedHoursForDay(toISODate(d));
      }
      return total;
    };

    const { monday: cM, friday: cF } = getCurrentWeekDates();
    const currentWeekHours = entries
      .filter(e => {
        const d = new Date(e.date + 'T12:00:00');
        const dw = d.getDay();
        if (dw === 0 || dw === 6) return false;
        return d >= cM && d <= cF;
      })
      .reduce((sum, e) => sum + e.workedHours, 0);
    const currentWeekExpectedHours = getWeekExpectedHours(cM);

    const { monday: pM, friday: pF } = getPreviousWeekDates();
    const previousWeekHours = entries
      .filter(e => {
        const d = new Date(e.date + 'T12:00:00');
        const dw = d.getDay();
        if (dw === 0 || dw === 6) return false;
        return d.getTime() >= pM.getTime() && d.getTime() <= pF.getTime();
      })
      .reduce((sum, e) => sum + e.workedHours, 0);
    const previousWeekExpectedHours = getWeekExpectedHours(pM);

    return { ...totals, autoCompensated, currentWeekHours, previousWeekHours, currentWeekExpectedHours, previousWeekExpectedHours };
  }, [entries, getCurrentWeekDates, getPreviousWeekDates]);

  const handleSignIn = async () => {
    if (!authEmail || !authPassword || authSubmitting) return;
    setAuthError('');
    setAuthSubmitting(true);
    const { error } = await supabase.auth.signInWithPassword({ email: authEmail, password: authPassword });
    if (error) setAuthError(error.message);
    setAuthSubmitting(false);
  };

  const handleSignUp = async () => {
    if (!authEmail || !authPassword || authSubmitting) return;
    setAuthError('');
    setAuthSubmitting(true);
    const { error } = await supabase.auth.signUp({
      email: authEmail,
      password: authPassword,
      options: { data: { full_name: authName } }
    });
    if (error) setAuthError(error.message);
    else setAuthError('Verifique seu e-mail para confirmar o cadastro.');
    setAuthSubmitting(false);
  };

  const handleSignOut = async () => {
    await supabase.auth.signOut();
  };

  const handleImportLocalData = () => {
    if (!localBackup) return;
    const merged = [...entries];
    localBackup.entries.forEach(localEntry => {
      if (!merged.some(e => e.date === localEntry.date)) merged.push(localEntry);
    });
    merged.sort((a, b) => new Date(b.date) - new Date(a.date));
    setEntries(merged.map(normalizeEntry));
    if (localBackup.hoursGoal && !hoursGoal.total) setHoursGoal(localBackup.hoursGoal);
    localStorage.setItem('supabase_migration_done', '1');
    setLocalBackup(null);
  };

  const handleDismissLocalImport = () => {
    localStorage.setItem('supabase_migration_done', '1');
    setLocalBackup(null);
  };

  const dismissBackupReminder = () => {
    if (session) localStorage.setItem(`backup_reminder_${session.user.id}`, new Date().toISOString().slice(0, 7));
    setShowBackupReminder(false);
  };

  const handleExportBackup = () => {
    const blob = new Blob(
      [JSON.stringify({ exportedAt: new Date().toISOString(), hoursGoal, entries }, null, 2)],
      { type: 'application/json' }
    );
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `backup_ponto_${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    dismissBackupReminder();
  };

  const handleResetAccumulatedBalance = () => {
    if (window.confirm('Isso vai zerar o saldo acumulado (horas extras ou em débito) de todos os registros a partir de 09/10/2026. Os registros de ponto não serão apagados, apenas o saldo. Essa ação não pode ser desfeita. Deseja continuar?')) {
      setEntries(entries.map(e => e.date >= WORK_SCHEDULE_40H_START_DATE ? { ...e, overtime: 0 } : e));
    }
  };

  if (authLoading) {
    return <div className={`flex items-center justify-center h-screen ${darkMode ? 'bg-gray-900 text-gray-100' : 'bg-slate-50 text-gray-800'}`}>Carregando...</div>;
  }

  if (!session) {
    const isSignUp = authMode === 'signup';
    return (
      <div className={`flex items-center justify-center h-screen ${darkMode ? 'bg-gray-900 text-gray-100' : 'bg-slate-50 text-gray-800'}`}>
        <form
          className={`w-80 space-y-3 p-6 rounded-2xl shadow-lg border ${darkMode ? 'bg-gray-800 border-gray-700' : 'bg-white border-slate-200'}`}
          onSubmit={(e) => { e.preventDefault(); isSignUp ? handleSignUp() : handleSignIn(); }}
        >
          <div className="flex items-center gap-2 mb-2">
            <Clock className={darkMode ? "text-blue-400" : "text-blue-600"} size={24} />
            <h1 className="text-lg font-bold">Controle de Ponto</h1>
          </div>
          <p className={`text-sm -mt-1 mb-1 ${darkMode ? 'text-gray-400' : 'text-slate-500'}`}>
            {isSignUp ? 'Crie sua conta para começar' : 'Entre com sua conta'}
          </p>
          {isSignUp && (
            <input aria-label="Nome" className={`w-full border p-2 rounded ${darkMode ? 'bg-gray-700 border-gray-600 text-white' : 'bg-white border-slate-300'}`}
              type="text" placeholder="Nome" autoComplete="name"
              value={authName} onChange={(e) => setAuthName(e.target.value)} />
          )}
          <input aria-label="E-mail" className={`w-full border p-2 rounded ${darkMode ? 'bg-gray-700 border-gray-600 text-white' : 'bg-white border-slate-300'}`}
            type="email" placeholder="E-mail" autoComplete="email"
            value={authEmail} onChange={(e) => setAuthEmail(e.target.value)} />
          <input aria-label="Senha" className={`w-full border p-2 rounded ${darkMode ? 'bg-gray-700 border-gray-600 text-white' : 'bg-white border-slate-300'}`}
            type="password" placeholder="Senha" autoComplete={isSignUp ? 'new-password' : 'current-password'}
            value={authPassword} onChange={(e) => setAuthPassword(e.target.value)} />
          {authError && <p className="text-red-500 text-sm">{authError}</p>}
          <button type="submit" disabled={authSubmitting} className="w-full bg-blue-600 disabled:opacity-60 text-white p-2 rounded font-bold">
            {authSubmitting ? (isSignUp ? 'Criando conta...' : 'Entrando...') : (isSignUp ? 'Criar conta' : 'Entrar')}
          </button>
          <button type="button" disabled={authSubmitting}
            onClick={() => { setAuthMode(isSignUp ? 'signin' : 'signup'); setAuthError(''); }}
            className={`w-full text-sm font-medium p-2 rounded disabled:opacity-60 ${darkMode ? 'text-blue-400 hover:bg-gray-700' : 'text-blue-600 hover:bg-slate-100'}`}>
            {isSignUp ? 'Já tem conta? Entrar' : 'Não tem conta? Criar conta'}
          </button>
        </form>
      </div>
    );
  }

  const getProgressPercentage = () => {
    if (hoursGoal.total <= 0) return 0;
    const compensated = Math.max(0, summary.autoCompensated || 0);
    return Math.min(100, (compensated / hoursGoal.total) * 100);
  };

  const getProgressColor = () => {
    const p = getProgressPercentage();
    if (p >= 100) return 'bg-emerald-500';
    if (p >= 70) return 'bg-amber-500';
    return 'bg-blue-500';
  };

  const getMonthReportData = () => {
    const [year, month] = reportMonth.split('-');
    const filtered = sortedEntries.filter(e => {
      const d = new Date(e.date + 'T12:00:00');
      return d.getFullYear() === parseInt(year) && (d.getMonth() + 1) === parseInt(month);
    });

    const rows = filtered.map(e => [
      new Date(e.date + 'T12:00:00').toLocaleDateString('pt-BR'),
      e.dayOfWeek, e.entry || '-', e.lunchOut || '-', e.lunchIn || '-', e.exit || '-',
      formatHoursMinutes(e.workedHours), formatHoursMinutes(e.expectedHours),
      (e.overtime > 0 ? '+' : '') + formatHoursMinutes(e.overtime),
      e.isDayOff ? 'Day-Off' : e.isAbsence ? 'Falta/Dispensa' : e.isHalfDay ? 'Meio Período' : 'Completo'
    ]);

    const totals = filtered.reduce((acc, e) => ({
      worked: acc.worked + e.workedHours,
      expected: acc.expected + e.expectedHours,
      overtime: acc.overtime + e.overtime
    }), { worked: 0, expected: 0, overtime: 0 });

    return { year, month, filtered, rows, totals };
  };

  const monthLabelFor = (year, month) =>
    new Date(parseInt(year), parseInt(month) - 1, 1).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });

  const exportMonthToCSV = () => {
    const { year, month, filtered, rows, totals } = getMonthReportData();
    if (filtered.length === 0) { alert('Nenhum registro encontrado para este período'); return; }

    const headers = ['Data','Dia da Semana','Entrada','Saída Almoço','Retorno Almoço','Saída','Horas Trabalhadas','Horas Esperadas','Saldo','Tipo'];
    const allRows = [...rows];
    allRows.push(['','','','','','','','','','']);
    allRows.push(['TOTAIS','','','','','',formatHoursMinutes(totals.worked),formatHoursMinutes(totals.expected),(totals.overtime > 0 ? '+' : '') + formatHoursMinutes(totals.overtime),'']);

    const csv = [headers, ...allRows].map(r => r.map(c => `"${c}"`).join(',')).join('\n');
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `ponto_${year}_${month}.csv`;
    link.click();
  };

  const exportMonthToPDF = () => {
    const { year, month, filtered, rows, totals } = getMonthReportData();
    if (filtered.length === 0) { alert('Nenhum registro encontrado para este período'); return; }

    const doc = new jsPDF({ orientation: 'landscape' });
    const monthLabel = monthLabelFor(year, month);

    doc.setFontSize(16);
    doc.text('Controle de Ponto', 14, 16);
    doc.setFontSize(11);
    doc.setTextColor(100);
    doc.text(`Relatório de ${monthLabel}`, 14, 23);

    autoTable(doc, {
      startY: 28,
      head: [['Data', 'Dia', 'Entrada', 'Saída Almoço', 'Retorno Almoço', 'Saída', 'Horas Trabalhadas', 'Horas Esperadas', 'Saldo', 'Tipo']],
      body: rows,
      foot: [['TOTAIS', '', '', '', '', '', formatHoursMinutes(totals.worked), formatHoursMinutes(totals.expected), (totals.overtime > 0 ? '+' : '') + formatHoursMinutes(totals.overtime), '']],
      styles: { fontSize: 8 },
      headStyles: { fillColor: [37, 99, 235] },
      footStyles: { fillColor: [241, 245, 249], textColor: 20, fontStyle: 'bold' },
    });

    doc.save(`ponto_${year}_${month}.pdf`);
  };

  // ── Relatório de Atividades: dados e exportação ─────────────────────────
  const getActivityReportRows = () => {
    const daysInMonth = getDaysInActivityMonth(activityMonth);
    const rows = [];
    for (let day = 1; day <= daysInMonth; day++) {
      const dateStr = `${activityMonth}-${String(day).padStart(2, '0')}`;
      const weekday = getDayOfWeek(dateStr);
      const dow = new Date(dateStr + 'T12:00:00').getDay();
      if (dow === 0 || dow === 6) {
        rows.push([day, weekday, '-', '-', '-', '-', dow === 0 ? 'Domingo' : 'Sábado']);
        continue;
      }
      ['manha', 'tarde'].forEach(period => {
        const e = getActivityEntry(day, period);
        rows.push([
          day, weekday, period === 'manha' ? 'Manhã' : 'Tarde',
          e.startTime || '-', e.endTime || '-', e.subject || '-', e.description || '-'
        ]);
      });
    }
    return rows;
  };

  const exportActivityToCSV = () => {
    const rows = getActivityReportRows();
    const headers = ['Dia', 'Dia da Semana', 'Período', 'Início', 'Fim', 'Assunto', 'Atividades'];
    const metaLines = [
      ['Relatório de Atividades'],
      [`Mês: ${activityMonthLabel}`],
      [`OS: ${activityOsNumber || '-'}`],
      [`Processo SEI: ${activitySeiProcess || '-'}`],
      [''],
    ];
    const csv = [...metaLines, headers, ...rows]
      .map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(','))
      .join('\n');
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `atividades_${activityMonth}.csv`;
    link.click();
  };

  const exportActivityToPDF = () => {
    const rows = getActivityReportRows();
    const doc = new jsPDF({ orientation: 'landscape' });

    doc.setFontSize(16);
    doc.text('Relatório de Atividades', 14, 16);
    doc.setFontSize(11);
    doc.setTextColor(100);
    doc.text(`Mês: ${activityMonthLabel}`, 14, 23);
    doc.text(`OS: ${activityOsNumber || '-'}     Processo SEI: ${activitySeiProcess || '-'}`, 14, 29);

    autoTable(doc, {
      startY: 34,
      head: [['Dia', 'Dia da Semana', 'Período', 'Início', 'Fim', 'Assunto', 'Atividades']],
      body: rows,
      styles: { fontSize: 8, cellWidth: 'wrap' },
      columnStyles: { 6: { cellWidth: 100 } },
      headStyles: { fillColor: [147, 51, 234] },
    });

    doc.save(`atividades_${activityMonth}.pdf`);
  };

  // Mês atual formatado para exibição
  const currentMonthLabel = new Date().toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });

  const displayName = session?.user?.user_metadata?.full_name || session?.user?.email || '';

  const renderHomePage = () => (
    <>
      {/* FORMULÁRIO */}
      <div ref={formRef} className={`p-6 rounded-2xl shadow-lg border transition-shadow ${darkMode ? 'bg-gray-800 border-gray-700' : 'bg-white border-slate-200'} ${editingIndex !== null ? (darkMode ? 'ring-2 ring-orange-500' : 'ring-2 ring-orange-400') : ''}`}>
        <div className={`flex items-center gap-3 mb-6 pb-4 border-b ${darkMode ? 'border-gray-700' : 'border-slate-200'}`}>
          <div className={`p-2 rounded-lg ${darkMode ? 'bg-blue-900/50' : 'bg-blue-100'}`}>
            <Clock className={darkMode ? "text-blue-400" : "text-blue-600"} size={24} />
          </div>
          <div>
            <h2 className="text-xl font-bold">{editingIndex !== null ? 'Editando Registro' : 'Registro de Ponto'}</h2>
            <p className={`text-sm ${darkMode ? 'text-gray-400' : 'text-slate-500'}`}>
              {editingIndex !== null ? 'Altere os horários e clique em Atualizar' : 'Preencha os horários do dia'}
            </p>
          </div>
        </div>

        {/* Nota CLT */}
        <div className={`mb-6 p-3 rounded-lg ${darkMode ? 'bg-gray-900/50' : 'bg-slate-50'}`}>
          <div className="flex items-start gap-2">
            <Info size={15} className={`mt-0.5 flex-shrink-0 ${darkMode ? 'text-blue-400' : 'text-blue-500'}`} />
            <p className={`text-sm ${darkMode ? 'text-gray-300' : 'text-slate-600'}`}>
              <span className="font-bold">CLT Art. 58 §1º:</span> Variações de até 5 minutos na entrada/saída não são computadas.{' '}
              Os campos de almoço são opcionais (1h descontada automaticamente se não preenchidos).{' '}
              Apenas um registro por dia é permitido.
            </p>
          </div>
        </div>

        <div className="rounded-xl p-2">
          <div className="grid grid-cols-1 md:grid-cols-5 gap-4">
            <div>
              <label htmlFor="entry-date" className={`block text-xs font-bold uppercase mb-1 ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>Data</label>
              <input id="entry-date" type="date" className={`w-full rounded-lg p-3 border ${darkMode ? 'bg-gray-700 border-gray-600 text-white' : 'bg-white border-slate-200'}`}
                value={currentEntry.date}
                onChange={e => setCurrentEntry({...currentEntry, date: e.target.value})} />
              {isNationalHoliday(currentEntry.date) && (
                <p className={`text-xs font-bold mt-1 ${darkMode ? 'text-amber-400' : 'text-amber-600'}`}>🎉 Feriado nacional — não conta como hora esperada</p>
              )}
              {isChristmasEve(currentEntry.date) && (
                <p className={`text-xs font-bold mt-1 ${darkMode ? 'text-amber-400' : 'text-amber-600'}`}>🎄 Véspera de Natal — jornada de 5h, sem intervalo de almoço</p>
              )}
            </div>
            {!currentEntry.isAbsence && !currentEntry.isDayOff && (
              <>
                <div>
                  <label htmlFor="entry-time" className={`block text-xs font-bold uppercase mb-1 ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>Entrada</label>
                  <input id="entry-time" type="time" className={`w-full rounded-lg p-3 border ${darkMode ? 'bg-gray-700 border-gray-600 text-white' : 'bg-white border-slate-200'}`}
                    value={currentEntry.entry}
                    onChange={e => { setCurrentEntry({...currentEntry, entry: e.target.value}); handleSuggestedExit(e.target.value, currentEntry.date); }} />
                </div>
                <div>
                  <label htmlFor="lunch-out" className={`block text-xs font-bold uppercase mb-1 flex items-center gap-1 ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>
                    <Utensils size={12} /> Saída Almoço
                  </label>
                  <input id="lunch-out" type="time" className={`w-full rounded-lg p-3 border ${darkMode ? 'bg-gray-700 border-gray-600 text-white' : 'bg-white border-slate-200'}`}
                    value={currentEntry.lunchOut}
                    onChange={e => setCurrentEntry({...currentEntry, lunchOut: e.target.value})} />
                  <p className={`text-xs mt-1 ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>Opcional</p>
                </div>
                <div>
                  <label htmlFor="lunch-in" className={`block text-xs font-bold uppercase mb-1 flex items-center gap-1 ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>
                    <Utensils size={12} /> Retorno Almoço
                  </label>
                  <input id="lunch-in" type="time" className={`w-full rounded-lg p-3 border ${darkMode ? 'bg-gray-700 border-gray-600 text-white' : 'bg-white border-slate-200'}`}
                    value={currentEntry.lunchIn}
                    onChange={e => setCurrentEntry({...currentEntry, lunchIn: e.target.value})} />
                  <p className={`text-xs mt-1 ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>Opcional</p>
                </div>
                <div>
                  <label htmlFor="exit-time" className={`block text-xs font-bold uppercase mb-1 ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>Saída</label>
                  <input id="exit-time" type="time" className={`w-full rounded-lg p-3 border ${darkMode ? 'bg-gray-700 border-gray-600 text-white' : 'bg-white border-slate-200'}`}
                    value={currentEntry.exit}
                    onChange={e => setCurrentEntry({...currentEntry, exit: e.target.value})} />
                  {suggestedExit.exact && (
                    <p className={`text-xs font-bold mt-1 ${darkMode ? 'text-blue-400' : 'text-blue-600'}`}>
                      Cumprir jornada do dia: {suggestedExit.exact}
                    </p>
                  )}
                  {suggestedExit.settle && (
                    <p className={`text-xs font-bold mt-0.5 ${darkMode ? 'text-emerald-400' : 'text-emerald-600'}`}>
                      Quitar saldo acumulado ({summary.overtime > 0 ? 'crédito' : 'débito'}): {suggestedExit.settle}
                    </p>
                  )}
                </div>
              </>
            )}
            <div className="flex items-end gap-2">
              <button onClick={addEntry} className={`flex-1 p-3 rounded-lg font-bold text-white flex items-center justify-center gap-2 ${editingIndex !== null ? 'bg-orange-500' : 'bg-blue-600'}`}>
                {editingIndex !== null ? <Save size={20}/> : <Plus size={20}/>}
                {editingIndex !== null ? 'Atualizar' : 'Lançar'}
              </button>
              {editingIndex !== null && (
                <button onClick={() => { setEditingIndex(null); setCurrentEntry({ date: new Date().toISOString().split('T')[0], entry: '', lunchOut: '', lunchIn: '', exit: '', isHalfDay: false, isAbsence: false, isDayOff: false }); }}
                  aria-label="Cancelar edição" className={`p-3 rounded-lg ${darkMode ? 'bg-gray-700' : 'bg-slate-100'}`}>
                  <X size={20}/>
                </button>
              )}
            </div>
          </div>
          <div className="mt-6 flex gap-6 text-sm font-medium">
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" className="w-4 h-4 rounded" checked={currentEntry.isHalfDay}
                onChange={e => setCurrentEntry({...currentEntry, isHalfDay: e.target.checked})} />
              Meio Período
            </label>
            <label className="flex items-center gap-2 cursor-pointer text-red-400">
              <input type="checkbox" className="w-4 h-4 rounded" checked={currentEntry.isAbsence}
                onChange={e => setCurrentEntry({...currentEntry, isAbsence: e.target.checked, isDayOff: e.target.checked ? false : currentEntry.isDayOff})} />
              Falta / Dispensa
            </label>
            <label className={`flex items-center gap-2 cursor-pointer ${darkMode ? 'text-purple-400' : 'text-purple-600'}`}>
              <input type="checkbox" className="w-4 h-4 rounded" checked={currentEntry.isDayOff}
                onChange={e => setCurrentEntry({...currentEntry, isDayOff: e.target.checked, isAbsence: e.target.checked ? false : currentEntry.isAbsence})} />
              Day-Off 🎂
            </label>
          </div>
        </div>
      </div>

      {entries.length > 0 && (
        <>
          {/* CARDS SEMANA / SALDO */}
          <div className="grid grid-cols-1 md:grid-cols-4 gap-6">
            {/* Semana Atual — destaque */}
            <div className={`md:col-span-2 p-8 rounded-2xl shadow-lg border ${darkMode ? 'bg-gradient-to-br from-blue-900 to-blue-800 border-blue-700' : 'bg-gradient-to-br from-blue-600 to-blue-500 border-blue-400'} text-white`}>
              <div className="flex items-center gap-2 mb-2">
                <Clock size={20} className="opacity-80" />
                <p className="text-sm font-bold uppercase opacity-80">Semana Atual</p>
                <span className="text-xs opacity-70">
                  ({new Date(getCurrentWeekDates().monday).toLocaleDateString('pt-BR', {day:'2-digit',month:'2-digit'})} –{' '}
                  {new Date(getCurrentWeekDates().friday).toLocaleDateString('pt-BR', {day:'2-digit',month:'2-digit'})})
                </span>
              </div>
              <p className="text-5xl font-black mb-1">{formatHoursMinutes(summary.currentWeekHours || 0)}</p>
              <p className="text-sm opacity-90 mb-4">
                de {summary.currentWeekExpectedHours}h semanais (seg a sex){summary.currentWeekExpectedHours < 40 && ' · desconta feriado'}
              </p>
              <div className={`h-2 rounded-full overflow-hidden ${darkMode ? 'bg-blue-950/50' : 'bg-blue-700/30'}`}>
                <div className="h-full bg-white/80 transition-all duration-500"
                  style={{ width: `${Math.min((summary.currentWeekHours / (summary.currentWeekExpectedHours || 1)) * 100, 100)}%` }}></div>
              </div>
              <p className="text-xs opacity-70 mt-2">
                {Math.min((summary.currentWeekHours / (summary.currentWeekExpectedHours || 1)) * 100, 100).toFixed(1)}% da meta semanal
                {summary.currentWeekHours >= summary.currentWeekExpectedHours && summary.currentWeekExpectedHours > 0 && ' · ⚡ Meta batida!'}
              </p>
            </div>

            {/* Semana Anterior */}
            <div className={`p-6 rounded-2xl shadow-lg border ${darkMode ? 'bg-gray-800 border-gray-700' : 'bg-white border-slate-200'}`}>
              <div className="flex flex-col gap-1 mb-2">
                <p className={`text-xs font-bold uppercase ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>Semana Anterior</p>
                <span className={`text-xs ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>
                  {new Date(getPreviousWeekDates().monday).toLocaleDateString('pt-BR', {day:'2-digit',month:'2-digit'})} –{' '}
                  {new Date(getPreviousWeekDates().friday).toLocaleDateString('pt-BR', {day:'2-digit',month:'2-digit'})}
                </span>
              </div>
              <p className="text-2xl font-black">{formatHoursMinutes(summary.previousWeekHours || 0)}</p>
              <p className={`text-xs mt-1 ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>
                de {summary.previousWeekExpectedHours}h semanais{summary.previousWeekExpectedHours < 40 && ' · desconta feriado'}
              </p>
              <div className={`mt-3 h-1.5 rounded-full overflow-hidden ${darkMode ? 'bg-gray-700' : 'bg-slate-200'}`}>
                <div className={`h-full ${darkMode ? 'bg-gray-400' : 'bg-slate-400'} transition-all duration-500`}
                  style={{ width: `${Math.min((summary.previousWeekHours / (summary.previousWeekExpectedHours || 1)) * 100, 100)}%` }}></div>
              </div>
            </div>

            {/* Saldo acumulado */}
            <div className={`p-6 rounded-2xl shadow-lg border ${summary.overtime >= 0
              ? (darkMode ? 'bg-emerald-900/20 border-emerald-800' : 'bg-emerald-50 border-emerald-100')
              : (darkMode ? 'bg-red-900/20 border-red-800' : 'bg-rose-50 border-rose-100')}`}>
              <p className={`text-xs font-bold uppercase mb-2 ${summary.overtime >= 0
                ? (darkMode ? 'text-emerald-400' : 'text-emerald-600')
                : (darkMode ? 'text-red-400' : 'text-red-600')}`}>Saldo Acumulado</p>
              <p className={`text-2xl font-black ${summary.overtime >= 0
                ? (darkMode ? 'text-emerald-300' : 'text-emerald-700')
                : (darkMode ? 'text-red-300' : 'text-red-700')}`}>
                {summary.overtime > 0 ? '+' : ''}{formatHoursMinutes(summary.overtime)}
              </p>
              <p className={`text-xs mt-2 ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>
                {summary.overtime >= 0 ? 'Horas extras acumuladas' : 'Horas em débito'}
              </p>
              {summary.overtime !== 0 && (
                <button onClick={handleResetAccumulatedBalance}
                  className={`mt-3 w-full text-xs font-bold py-1.5 rounded-lg border flex items-center justify-center gap-1.5 transition-colors ${darkMode ? 'border-gray-700 text-gray-400 hover:bg-gray-700/50' : 'border-slate-200 text-slate-500 hover:bg-slate-100'}`}>
                  <Eraser size={14} /> Zerar saldo acumulado
                </button>
              )}
            </div>
          </div>

          {/* META DE HORAS */}
          <div className={`p-6 rounded-2xl shadow-lg border ${darkMode ? 'bg-gray-800 border-gray-700' : 'bg-white border-slate-200'}`}>
            <div className="flex items-center gap-3 mb-6">
              <Target className={darkMode ? "text-blue-400" : "text-indigo-600"} size={24} />
              <h2 className="text-lg font-bold">Meta de Horas a Compensar</h2>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <div>
                <label htmlFor="goal-hours" className={`block text-xs font-bold uppercase mb-1 ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>Total de horas a compensar</label>
                <div className="flex gap-2">
                  <div className="flex-1 min-w-0 relative">
                    <input id="goal-hours" aria-label="Horas" type="number" step="1" min="0" inputMode="numeric" placeholder="0"
                      className={`w-full rounded-lg p-3 pr-8 border ${darkMode ? 'bg-gray-700 border-gray-600 text-white' : 'bg-white border-slate-300'}`}
                      value={Math.floor(hoursGoal.total || 0) || ''}
                      onChange={e => {
                        const goalHours = Math.max(0, parseInt(e.target.value, 10) || 0);
                        const goalMinutes = Math.round(((hoursGoal.total || 0) % 1) * 60);
                        setHoursGoal({...hoursGoal, total: goalHours + goalMinutes / 60});
                      }} />
                    <span aria-hidden="true" className={`absolute right-3 top-1/2 -translate-y-1/2 text-xs font-bold ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>h</span>
                  </div>
                  <div className="flex-1 min-w-0 relative">
                    <input id="goal-minutes" aria-label="Minutos" type="number" step="1" min="0" max="59" inputMode="numeric" placeholder="0"
                      className={`w-full rounded-lg p-3 pr-10 border ${darkMode ? 'bg-gray-700 border-gray-600 text-white' : 'bg-white border-slate-300'}`}
                      value={Math.round(((hoursGoal.total || 0) % 1) * 60) || ''}
                      onChange={e => {
                        const goalHours = Math.floor(hoursGoal.total || 0);
                        const goalMinutes = Math.min(59, Math.max(0, parseInt(e.target.value, 10) || 0));
                        setHoursGoal({...hoursGoal, total: goalHours + goalMinutes / 60});
                      }} />
                    <span aria-hidden="true" className={`absolute right-3 top-1/2 -translate-y-1/2 text-xs font-bold ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>min</span>
                  </div>
                </div>
                <p className={`text-xs mt-1 ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>Ex: 1h e 56min</p>
              </div>
              <div>
                <label htmlFor="goal-deadline" className={`block text-xs font-bold uppercase mb-1 ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>Data limite</label>
                <input id="goal-deadline" type="date"
                  className={`w-full rounded-lg p-3 border ${darkMode ? 'bg-gray-700 border-gray-600 text-white' : 'bg-white border-slate-300'}`}
                  value={hoursGoal.deadline}
                  onChange={e => setHoursGoal({...hoursGoal, deadline: e.target.value})} />
              </div>
            </div>
            <div className="mt-6 space-y-2">
              <div className="flex justify-between">
                <span className="text-sm">Progresso: {formatHoursMinutes(summary.autoCompensated || 0)} / {formatHoursMinutes(hoursGoal.total)}</span>
                <span className="text-sm font-bold">{getProgressPercentage().toFixed(1)}%</span>
              </div>
              <div className={`h-3 rounded-full overflow-hidden ${darkMode ? 'bg-gray-700' : 'bg-slate-200'}`}>
                <div className={`h-full ${getProgressColor()} transition-all duration-500`} style={{ width: `${getProgressPercentage()}%` }}></div>
              </div>
              {getProgressPercentage() >= 100 && (
                <div className={`flex items-center gap-2 mt-2 ${darkMode ? 'text-emerald-400' : 'text-emerald-600'}`}>
                  <CheckCircle size={16} />
                  <span className="text-sm font-medium">Meta concluída! 🎉</span>
                </div>
              )}
              <p className={`text-xs mt-2 ${darkMode ? 'text-gray-400' : 'text-slate-500'}`}>
                💡 Suas horas extras positivas são contabilizadas automaticamente
              </p>
            </div>
          </div>

          {/* REGISTROS DO MÊS ATUAL */}
          <div className={`rounded-2xl shadow-lg overflow-hidden border ${darkMode ? 'bg-gray-800 border-gray-700' : 'bg-white border-slate-200'}`}>
            <div className={`p-4 border-b ${darkMode ? 'border-gray-700' : 'border-slate-200'} flex justify-between items-center`}>
              <div>
                <h3 className="text-lg font-bold capitalize">
                  Registros de {currentMonthLabel}
                </h3>
                <p className={`text-xs mt-0.5 ${darkMode ? 'text-gray-400' : 'text-slate-500'}`}>
                  {currentMonthEntries.length} registro{currentMonthEntries.length !== 1 ? 's' : ''} este mês
                </p>
              </div>
              {currentMonthEntries.length > 0 && (
                <div className={`text-sm font-bold px-3 py-1 rounded-lg ${darkMode ? 'bg-gray-700' : 'bg-slate-100'}`}>
                  Total: {formatHoursMinutes(currentMonthEntries.reduce((s, e) => s + e.workedHours, 0))}
                </div>
              )}
            </div>

            {currentMonthEntries.length === 0 ? (
              <div className={`p-10 text-center ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>
                Nenhum registro para {currentMonthLabel}.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[640px]">
                  <thead className={darkMode ? 'bg-gray-900/50' : 'bg-slate-50'}>
                    <tr className={`border-b ${darkMode ? 'border-gray-700' : 'border-slate-200'}`}>
                      <th className="px-6 py-4 text-xs font-bold uppercase text-left">Data</th>
                      <th className="px-6 py-4 text-xs font-bold uppercase text-left">Período</th>
                      <th className="px-6 py-4 text-xs font-bold uppercase text-center">Horas Trabalhadas</th>
                      <th className="px-6 py-4 text-xs font-bold uppercase text-center">Saldo</th>
                      <th className="px-6 py-4 text-xs font-bold uppercase text-right">Ações</th>
                    </tr>
                  </thead>
                  <tbody>
                    {currentMonthEntries.map((entry, i) => (
                      <tr key={i} className={`border-b ${darkMode ? 'border-gray-700/50 hover:bg-gray-700/50' : 'border-slate-100 hover:bg-slate-50'} ${entry.isAbsence ? (darkMode ? 'bg-red-900/20' : 'bg-red-50/30') : entry.isDayOff ? (darkMode ? 'bg-purple-900/20' : 'bg-purple-50/30') : ''}`}>
                        <td className="px-6 py-4">
                          <span className="block font-bold">{new Date(entry.date + 'T12:00:00').toLocaleDateString('pt-BR')}</span>
                          <span className={`text-xs font-bold uppercase ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>{entry.dayOfWeek}</span>
                        </td>
                        <td className="px-6 py-4 text-sm">
                          {entry.isAbsence ? (
                            <span className={`font-bold ${darkMode ? 'text-red-400' : 'text-red-500'}`}>FALTA / DISPENSA</span>
                          ) : entry.isDayOff ? (
                            <span className={`font-bold ${darkMode ? 'text-purple-400' : 'text-purple-600'}`}>DAY-OFF 🎂</span>
                          ) : (
                            <div className="space-y-0.5">
                              <div><span className="font-medium">Entrada:</span> {entry.entry}</div>
                              <div><span className="font-medium">Almoço:</span> {entry.lunchOut || '–'} → {entry.lunchIn || '–'}</div>
                              <div><span className="font-medium">Saída:</span> {entry.exit}</div>
                            </div>
                          )}
                        </td>
                        <td className="px-6 py-4 text-center font-bold">
                          {entry.isAbsence || entry.isDayOff ? '–' : formatHoursMinutes(entry.workedHours)}
                        </td>
                        <td className={`px-6 py-4 text-center font-black ${entry.overtime >= 0 ? 'text-emerald-500' : 'text-red-500'}`}>
                          {entry.overtime > 0 ? '+' : ''}{formatHoursMinutes(entry.overtime)}
                        </td>
                        <td className="px-6 py-4 text-right space-x-2">
                          <button onClick={() => {
                            const index = sortedEntries.findIndex(e => e.date === entry.date && e.entry === entry.entry);
                            setEditingIndex(index);
                            setCurrentEntry(entry);
                          }} aria-label={`Editar registro de ${new Date(entry.date + 'T12:00:00').toLocaleDateString('pt-BR')}`}
                            className="p-2 rounded-lg text-blue-400 hover:bg-blue-400/10 transition-colors">
                            <Edit2 size={16}/>
                          </button>
                          <button onClick={() => {
                            const index = sortedEntries.findIndex(e => e.date === entry.date && e.entry === entry.entry);
                            deleteEntry(index);
                          }} aria-label={`Excluir registro de ${new Date(entry.date + 'T12:00:00').toLocaleDateString('pt-BR')}`}
                            className="p-2 rounded-lg text-red-400 hover:bg-red-400/10 transition-colors">
                            <Trash2 size={16}/>
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </>
  );

  const renderReportsPage = () => (
    <div className={`p-6 rounded-2xl shadow-lg border ${darkMode ? 'bg-gray-800 border-gray-700' : 'bg-white border-slate-200'}`}>
      <div className={`flex items-center gap-3 mb-6 pb-4 border-b ${darkMode ? 'border-gray-700' : 'border-slate-200'}`}>
        <div className={`p-2 rounded-lg ${darkMode ? 'bg-green-900/50' : 'bg-green-100'}`}>
          <FileText className={darkMode ? "text-green-400" : "text-green-600"} size={24} />
        </div>
        <div>
          <h2 className="text-xl font-bold">Relatórios e Exportação</h2>
          <p className={`text-sm ${darkMode ? 'text-gray-400' : 'text-slate-500'}`}>Exporte todos os registros para análise</p>
        </div>
      </div>

      <div className="space-y-6">
        <div className={`p-4 rounded-lg ${darkMode ? 'bg-gray-900/50' : 'bg-slate-50'}`}>
          <h3 className="text-lg font-bold mb-3">Exportar Relatório Mensal</h3>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
            <div className="md:col-span-2">
              <label htmlFor="report-month" className={`block text-xs font-bold uppercase mb-1 ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>Selecione o mês</label>
              <input id="report-month" type="month"
                className={`w-full rounded-lg p-3 border ${darkMode ? 'bg-gray-700 border-gray-600 text-white' : 'bg-white border-slate-300'}`}
                value={reportMonth}
                onChange={e => setReportMonth(e.target.value)} />
            </div>
            <div className="flex items-end">
              <button onClick={exportMonthToCSV}
                className={`w-full p-3 rounded-lg font-bold flex items-center justify-center gap-2 ${darkMode ? 'bg-green-700 hover:bg-green-600' : 'bg-green-600 hover:bg-green-700'} text-white transition-colors`}>
                <Download size={20} /> CSV
              </button>
            </div>
            <div className="flex items-end">
              <button onClick={exportMonthToPDF}
                className={`w-full p-3 rounded-lg font-bold flex items-center justify-center gap-2 ${darkMode ? 'bg-red-700 hover:bg-red-600' : 'bg-red-600 hover:bg-red-700'} text-white transition-colors`}>
                <Download size={20} /> PDF
              </button>
            </div>
          </div>
        </div>

        <div className={`p-4 rounded-lg ${darkMode ? 'bg-gray-900/50' : 'bg-slate-50'}`}>
          <h3 className="text-lg font-bold mb-3">Estatísticas Gerais</h3>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className={`p-4 rounded-lg ${darkMode ? 'bg-gray-800' : 'bg-white'} border ${darkMode ? 'border-gray-700' : 'border-slate-200'}`}>
              <p className={`text-xs font-bold uppercase mb-1 ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>Total de Registros</p>
              <p className="text-2xl font-bold">{entries.length}</p>
            </div>
            <div className={`p-4 rounded-lg ${darkMode ? 'bg-gray-800' : 'bg-white'} border ${darkMode ? 'border-gray-700' : 'border-slate-200'}`}>
              <p className={`text-xs font-bold uppercase mb-1 ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>Período Abrangido</p>
              <p className="text-lg font-bold">
                {entries.length > 0
                  ? `${new Date(entries[entries.length-1].date + 'T12:00:00').toLocaleDateString('pt-BR')} → ${new Date(entries[0].date + 'T12:00:00').toLocaleDateString('pt-BR')}`
                  : 'Nenhum registro'}
              </p>
            </div>
            <div className={`p-4 rounded-lg ${darkMode ? 'bg-gray-800' : 'bg-white'} border ${darkMode ? 'border-gray-700' : 'border-slate-200'}`}>
              <p className={`text-xs font-bold uppercase mb-1 ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>Horas Totais Trabalhadas</p>
              <p className="text-2xl font-bold">{formatHoursMinutes(summary.worked)}</p>
            </div>
          </div>
        </div>

        <div className={`p-4 rounded-lg ${darkMode ? 'bg-gray-900/50' : 'bg-slate-50'}`}>
          <div className="flex flex-col md:flex-row justify-between md:items-center gap-3 mb-3">
            <h3 className="text-lg font-bold">Registros Completos ({filteredReportEntries.length}{filteredReportEntries.length !== entries.length ? ` de ${entries.length}` : ''})</h3>
            <p className={`text-sm ${darkMode ? 'text-gray-400' : 'text-slate-500'}`}>Do mais recente ao mais antigo</p>
          </div>
          <div className="mb-3">
            <label htmlFor="report-search" className="sr-only">Buscar por data</label>
            <input id="report-search" type="text" placeholder="Buscar por data (ex: 15/03, 2026-03 ou Seg)"
              value={reportSearch} onChange={e => setReportSearch(e.target.value)}
              className={`w-full rounded-lg p-2.5 border text-sm ${darkMode ? 'bg-gray-700 border-gray-600 text-white placeholder-gray-400' : 'bg-white border-slate-300 placeholder-slate-400'}`} />
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className={`border-b ${darkMode ? 'border-gray-700' : 'border-slate-200'}`}>
                  <th className="py-2 px-3 text-left">Data</th>
                  <th className="py-2 px-3 text-left">Entrada</th>
                  <th className="py-2 px-3 text-left">Almoço</th>
                  <th className="py-2 px-3 text-left">Saída</th>
                  <th className="py-2 px-3 text-right">Horas</th>
                  <th className="py-2 px-3 text-right">Ações</th>
                </tr>
              </thead>
              <tbody>
                {filteredReportEntries.map((entry, i) => (
                  <tr key={i} className={`border-b ${darkMode ? 'border-gray-800 hover:bg-gray-700/30' : 'border-slate-100 hover:bg-slate-50'}`}>
                    <td className="py-2 px-3">
                      {new Date(entry.date + 'T12:00:00').toLocaleDateString('pt-BR')}
                      <div className={`text-xs ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>{entry.dayOfWeek}</div>
                    </td>
                    <td className="py-2 px-3">{entry.entry || '–'}</td>
                    <td className="py-2 px-3">
                      {entry.lunchOut && entry.lunchIn ? `${entry.lunchOut} → ${entry.lunchIn}` : '1h automática'}
                    </td>
                    <td className="py-2 px-3">{entry.exit || '–'}</td>
                    <td className={`py-2 px-3 text-right font-bold ${entry.overtime >= 0 ? (darkMode ? 'text-emerald-400' : 'text-emerald-600') : (darkMode ? 'text-red-400' : 'text-red-600')}`}>
                      {formatHoursMinutes(entry.workedHours)}
                    </td>
                    <td className="py-2 px-3 text-right space-x-2">
                      <button onClick={() => {
                        const index = entries.findIndex(e => e.date === entry.date && e.entry === entry.entry);
                        setEditingIndex(index);
                        setCurrentEntry(entry);
                        setCurrentPage('home');
                      }} aria-label={`Editar registro de ${new Date(entry.date + 'T12:00:00').toLocaleDateString('pt-BR')}`}
                        className={`p-1.5 rounded ${darkMode ? 'text-blue-400 hover:bg-gray-700' : 'text-blue-500 hover:bg-slate-100'}`}>
                        <Edit2 size={14} />
                      </button>
                      <button onClick={() => {
                        const index = entries.findIndex(e => e.date === entry.date && e.entry === entry.entry);
                        if (window.confirm(`Deseja excluir o registro de ${new Date(entry.date + 'T12:00:00').toLocaleDateString('pt-BR')}?`)) deleteEntry(index);
                      }} aria-label={`Excluir registro de ${new Date(entry.date + 'T12:00:00').toLocaleDateString('pt-BR')}`}
                        className={`p-1.5 rounded ${darkMode ? 'text-red-400 hover:bg-gray-700' : 'text-red-500 hover:bg-slate-100'}`}>
                        <Trash2 size={14} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {filteredReportEntries.length === 0 && (
              <p className={`text-center py-4 ${darkMode ? 'text-gray-400' : 'text-slate-500'}`}>
                {entries.length === 0 ? 'Nenhum registro encontrado' : `Nenhum registro corresponde a "${reportSearch}"`}
              </p>
            )}
          </div>
        </div>
      </div>
    </div>
  );

  const renderActivityReportPage = () => {
    const daysInMonth = getDaysInActivityMonth(activityMonth);
    const days = Array.from({ length: daysInMonth }, (_, i) => i + 1);

    return (
      <div className="space-y-6">
        <div className={`p-6 rounded-2xl shadow-lg border ${darkMode ? 'bg-gray-800 border-gray-700' : 'bg-white border-slate-200'}`}>
          <div className={`flex items-center gap-3 mb-6 pb-4 border-b ${darkMode ? 'border-gray-700' : 'border-slate-200'}`}>
            <div className={`p-2 rounded-lg ${darkMode ? 'bg-purple-900/50' : 'bg-purple-100'}`}>
              <ClipboardList className={darkMode ? "text-purple-400" : "text-purple-600"} size={24} />
            </div>
            <div>
              <h2 className="text-xl font-bold">Relatório de Atividades</h2>
              <p className={`text-sm ${darkMode ? 'text-gray-400' : 'text-slate-500'}`}>Registro diário opcional, salvo separadamente por mês</p>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
            <div>
              <label htmlFor="activity-month" className={`block text-xs font-bold uppercase mb-1 ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>Mês</label>
              <input id="activity-month" type="month"
                className={`w-full rounded-lg p-3 border ${darkMode ? 'bg-gray-700 border-gray-600 text-white' : 'bg-white border-slate-300'}`}
                value={activityMonth} onChange={e => setActivityMonth(e.target.value)} />
            </div>
            <div>
              <label htmlFor="activity-os" className={`block text-xs font-bold uppercase mb-1 ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>Número da OS</label>
              <input id="activity-os" type="text" placeholder="Ex: 013-2026"
                className={`w-full rounded-lg p-3 border ${darkMode ? 'bg-gray-700 border-gray-600 text-white' : 'bg-white border-slate-300'}`}
                value={activityOsNumber} onChange={e => setActivityOsNumber(e.target.value)} />
            </div>
            <div className="md:col-span-2">
              <label htmlFor="activity-sei" className={`block text-xs font-bold uppercase mb-1 ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>Processo SEI</label>
              <input id="activity-sei" type="text" placeholder="Ex: 00000.000000/2026-00"
                className={`w-full rounded-lg p-3 border ${darkMode ? 'bg-gray-700 border-gray-600 text-white' : 'bg-white border-slate-300'}`}
                value={activitySeiProcess} onChange={e => setActivitySeiProcess(e.target.value)} />
            </div>
          </div>

          <div className="flex gap-3 mt-4">
            <button onClick={exportActivityToCSV}
              className={`flex-1 p-3 rounded-lg font-bold flex items-center justify-center gap-2 ${darkMode ? 'bg-green-700 hover:bg-green-600' : 'bg-green-600 hover:bg-green-700'} text-white transition-colors`}>
              <Download size={20} /> Exportar CSV
            </button>
            <button onClick={exportActivityToPDF}
              className={`flex-1 p-3 rounded-lg font-bold flex items-center justify-center gap-2 ${darkMode ? 'bg-red-700 hover:bg-red-600' : 'bg-red-600 hover:bg-red-700'} text-white transition-colors`}>
              <Download size={20} /> Exportar PDF
            </button>
          </div>
        </div>

        <div className={`p-6 rounded-2xl shadow-lg border ${darkMode ? 'bg-gray-800 border-gray-700' : 'bg-white border-slate-200'}`}>
          <h3 className="text-lg font-bold mb-4">Assuntos</h3>
          <div className="flex gap-2 mb-4">
            <label htmlFor="activity-new-subject" className="sr-only">Novo assunto</label>
            <input id="activity-new-subject" type="text" placeholder="Nome do assunto"
              value={newSubjectInput} onChange={e => setNewSubjectInput(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addActivitySubject(); } }}
              className={`flex-1 rounded-lg p-2.5 border ${darkMode ? 'bg-gray-700 border-gray-600 text-white' : 'bg-white border-slate-300'}`} />
            <button type="button" onClick={addActivitySubject}
              className={`px-4 rounded-lg font-bold flex items-center gap-1.5 ${darkMode ? 'bg-purple-700 hover:bg-purple-600' : 'bg-purple-600 hover:bg-purple-700'} text-white`}>
              <Plus size={16} /> Adicionar
            </button>
          </div>
          {activitySubjects.length === 0 ? (
            <p className={`text-sm ${darkMode ? 'text-gray-400' : 'text-slate-500'}`}>Nenhum assunto cadastrado ainda. Adicione acima — eles aparecerão como opções na grade diária.</p>
          ) : (
            <div className="space-y-2">
              {activitySubjects.map(subject => (
                <div key={subject} className={`flex items-center justify-between gap-3 p-2.5 rounded-lg ${darkMode ? 'bg-gray-900/50' : 'bg-slate-50'}`}>
                  <span className="text-sm">{subject}</span>
                  <div className="flex items-center gap-2 flex-shrink-0">
                    <span className={`text-xs font-bold px-2 py-1 rounded-full ${darkMode ? 'bg-gray-700 text-gray-300' : 'bg-slate-200 text-slate-600'}`}>
                      {activitySubjectCounts[subject] || 0}x
                    </span>
                    <button type="button" onClick={() => removeActivitySubject(subject)} aria-label={`Remover assunto ${subject}`}
                      className={`p-1.5 rounded-lg ${darkMode ? 'text-gray-400 hover:bg-gray-700' : 'text-slate-400 hover:bg-slate-100'}`}>
                      <X size={14} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className={`p-6 rounded-2xl shadow-lg border ${darkMode ? 'bg-gray-800 border-gray-700' : 'bg-white border-slate-200'}`}>
          <h3 className="text-lg font-bold mb-4 capitalize">Atividades Diárias — {activityMonthLabel}</h3>
          <div className="space-y-3">
            {days.map(day => {
              const dateStr = `${activityMonth}-${String(day).padStart(2, '0')}`;
              const weekday = getDayOfWeek(dateStr);
              const dow = new Date(dateStr + 'T12:00:00').getDay();
              const isWeekend = dow === 0 || dow === 6;

              return (
                <div key={day} className={`rounded-xl border overflow-hidden ${darkMode ? 'border-gray-700' : 'border-slate-200'}`}>
                  <div className={`px-4 py-2 text-xs font-bold uppercase flex items-center justify-between ${darkMode ? 'bg-gray-900/50 text-gray-400' : 'bg-slate-50 text-slate-500'}`}>
                    <span>Dia {day} — {weekday}</span>
                    {isWeekend && <span>{dow === 0 ? 'Domingo' : 'Sábado'}</span>}
                  </div>
                  {!isWeekend && (
                    <div className="p-4 space-y-4">
                      {['manha', 'tarde'].map(period => {
                        const entry = getActivityEntry(day, period);
                        const idBase = `activity-${day}-${period}`;
                        return (
                          <div key={period} className="grid grid-cols-1 md:grid-cols-5 gap-3">
                            <div className={`text-xs font-bold uppercase self-center ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>
                              {period === 'manha' ? 'Manhã' : 'Tarde'}
                            </div>
                            <div>
                              <label htmlFor={`${idBase}-start`} className="sr-only">Início ({period === 'manha' ? 'manhã' : 'tarde'}, dia {day})</label>
                              <input id={`${idBase}-start`} type="time" value={entry.startTime}
                                onChange={e => updateActivityEntry(day, period, 'startTime', e.target.value)}
                                className={`w-full rounded-lg p-2 border text-sm ${darkMode ? 'bg-gray-700 border-gray-600 text-white' : 'bg-white border-slate-300'}`} />
                            </div>
                            <div>
                              <label htmlFor={`${idBase}-end`} className="sr-only">Fim ({period === 'manha' ? 'manhã' : 'tarde'}, dia {day})</label>
                              <input id={`${idBase}-end`} type="time" value={entry.endTime}
                                onChange={e => updateActivityEntry(day, period, 'endTime', e.target.value)}
                                className={`w-full rounded-lg p-2 border text-sm ${darkMode ? 'bg-gray-700 border-gray-600 text-white' : 'bg-white border-slate-300'}`} />
                            </div>
                            <div>
                              <label htmlFor={`${idBase}-subject`} className="sr-only">Assunto ({period === 'manha' ? 'manhã' : 'tarde'}, dia {day})</label>
                              <select id={`${idBase}-subject`} value={entry.subject}
                                onChange={e => updateActivityEntry(day, period, 'subject', e.target.value)}
                                className={`w-full rounded-lg p-2 border text-sm ${darkMode ? 'bg-gray-700 border-gray-600 text-white' : 'bg-white border-slate-300'}`}>
                                <option value="">— assunto —</option>
                                {activitySubjects.map(s => <option key={s} value={s}>{s}</option>)}
                              </select>
                            </div>
                            <div>
                              <label htmlFor={`${idBase}-desc`} className="sr-only">Atividades ({period === 'manha' ? 'manhã' : 'tarde'}, dia {day})</label>
                              <textarea id={`${idBase}-desc`} rows={1} placeholder="Atividades..." value={entry.description}
                                onChange={e => updateActivityEntry(day, period, 'description', e.target.value)}
                                className={`w-full rounded-lg p-2 border text-sm resize-y ${darkMode ? 'bg-gray-700 border-gray-600 text-white' : 'bg-white border-slate-300'}`} />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    );
  };

  const renderContent = () => {
    switch (currentPage) {
      case 'home': return renderHomePage();
      case 'reports': return renderReportsPage();
      case 'activity': return activityReportsEnabled ? renderActivityReportPage() : renderHomePage();
      default: return renderHomePage();
    }
  };

  return (
    <div className={`min-h-screen flex ${darkMode ? 'bg-gray-900 text-gray-100' : 'bg-slate-50 text-gray-800'}`}>

      {/* SIDEBAR */}
      <div className={`fixed inset-y-0 left-0 z-50 w-64 transform transition-transform duration-300 ease-in-out ${sidebarOpen ? 'translate-x-0' : '-translate-x-full'} ${darkMode ? 'bg-gray-800 border-gray-700' : 'bg-white border-slate-200'} border-r`}>
        <div className={`flex items-center justify-between p-6 border-b ${darkMode ? 'border-gray-700' : 'border-slate-200'}`}>
          <h2 className="text-xl font-bold">Menu</h2>
          <button onClick={() => setSidebarOpen(false)} aria-label="Fechar menu" className={`p-2 rounded-lg ${darkMode ? 'hover:bg-gray-700' : 'hover:bg-slate-100'}`}>
            <ChevronLeft size={20} />
          </button>
        </div>
        <nav className="p-4 space-y-2">
          {[
            { id: 'home', label: 'Início', Icon: Home },
            { id: 'reports', label: 'Relatórios', Icon: FileText },
            ...(activityReportsEnabled ? [{ id: 'activity', label: 'Relatório de Atividades', Icon: ClipboardList }] : [])
          ].map(({ id, label, Icon }) => (
            <button key={id}
              onClick={() => { setCurrentPage(id); setSidebarOpen(false); }}
              className={`w-full flex items-center gap-3 px-4 py-3 rounded-lg font-medium transition-colors ${
                currentPage === id
                  ? (darkMode ? 'bg-blue-600 text-white' : 'bg-blue-500 text-white')
                  : (darkMode ? 'hover:bg-gray-700 text-gray-300' : 'hover:bg-slate-100 text-slate-700')
              }`}>
              <Icon size={20} /> {label}
            </button>
          ))}
          <button
            onClick={() => { setCalculatorOpen(true); setSidebarOpen(false); }}
            className={`w-full flex items-center gap-3 px-4 py-3 rounded-lg font-medium transition-colors ${darkMode ? 'hover:bg-gray-700 text-gray-300' : 'hover:bg-slate-100 text-slate-700'}`}>
            <Calculator size={20} /> Calculadoras
          </button>

          <div className={`mt-4 pt-4 border-t ${darkMode ? 'border-gray-700' : 'border-slate-200'}`}>
            <label className="flex items-center justify-between gap-3 px-4 py-2 cursor-pointer">
              <span className={`flex items-center gap-2 text-sm font-medium ${darkMode ? 'text-gray-300' : 'text-slate-700'}`}>
                <ClipboardList size={18} /> Relatório de Atividades
              </span>
              <span className="relative inline-flex flex-shrink-0">
                <input type="checkbox" className="peer sr-only" checked={activityReportsEnabled}
                  onChange={e => {
                    setActivityReportsEnabled(e.target.checked);
                    if (!e.target.checked && currentPage === 'activity') setCurrentPage('home');
                  }} />
                <span className={`w-10 h-6 rounded-full transition-colors peer-checked:bg-blue-600 ${darkMode ? 'bg-gray-600' : 'bg-slate-300'}`}></span>
                <span className="absolute top-0.5 left-0.5 w-5 h-5 bg-white rounded-full shadow transition-transform peer-checked:translate-x-4"></span>
              </span>
            </label>
            <p className={`px-4 mt-1 text-xs ${darkMode ? 'text-gray-500' : 'text-slate-400'}`}>Recurso opcional — ative só se for usar.</p>
          </div>
        </nav>
      </div>

      {sidebarOpen && <div className="fixed inset-0 bg-black/50 z-40" onClick={() => setSidebarOpen(false)}></div>}

      {/* PAINEL DE CALCULADORAS — ocupa só parte da tela, sem bloquear o resto */}
      <div className={`fixed inset-y-0 right-0 z-50 w-full max-w-sm md:max-w-md transform transition-transform duration-300 ease-in-out ${calculatorOpen ? 'translate-x-0' : 'translate-x-full'} ${darkMode ? 'bg-gray-800 border-gray-700' : 'bg-white border-slate-200'} border-l shadow-2xl flex flex-col`}>
        <div className={`flex items-center justify-between p-5 border-b ${darkMode ? 'border-gray-700' : 'border-slate-200'}`}>
          <div className="flex items-center gap-2">
            <Calculator className={darkMode ? "text-blue-400" : "text-blue-600"} size={22} />
            <h2 className="text-lg font-bold">Calculadoras</h2>
          </div>
          <button onClick={() => setCalculatorOpen(false)} aria-label="Fechar calculadoras" className={`p-2 rounded-lg ${darkMode ? 'hover:bg-gray-700' : 'hover:bg-slate-100'}`}>
            <ChevronRight size={20} />
          </button>
        </div>

        <div role="tablist" className={`flex border-b ${darkMode ? 'border-gray-700' : 'border-slate-200'}`}>
          <button role="tab" aria-selected={calcTab === 'sum'} onClick={() => setCalcTab('sum')}
            className={`flex-1 py-3 text-sm font-bold ${calcTab === 'sum'
              ? (darkMode ? 'text-blue-400 border-b-2 border-blue-400' : 'text-blue-600 border-b-2 border-blue-600')
              : (darkMode ? 'text-gray-400' : 'text-slate-400')}`}>
            Soma / Subtração
          </button>
          <button role="tab" aria-selected={calcTab === 'diff'} onClick={() => setCalcTab('diff')}
            className={`flex-1 py-3 text-sm font-bold ${calcTab === 'diff'
              ? (darkMode ? 'text-blue-400 border-b-2 border-blue-400' : 'text-blue-600 border-b-2 border-blue-600')
              : (darkMode ? 'text-gray-400' : 'text-slate-400')}`}>
            Diferença entre Horários
          </button>
          <button role="tab" aria-selected={calcTab === 'multiply'} onClick={() => setCalcTab('multiply')}
            className={`flex-1 py-3 text-sm font-bold ${calcTab === 'multiply'
              ? (darkMode ? 'text-blue-400 border-b-2 border-blue-400' : 'text-blue-600 border-b-2 border-blue-600')
              : (darkMode ? 'text-gray-400' : 'text-slate-400')}`}>
            Multiplicar
          </button>
        </div>

        <div className="p-5 space-y-4 overflow-y-auto flex-1">
          {calcTab === 'sum' ? (
            <>
              <p className={`text-sm ${darkMode ? 'text-gray-400' : 'text-slate-500'}`}>
                Some ou subtraia várias durações em horas e minutos — aceita qualquer quantidade de horas (ex: 28h − 2h41min).
              </p>
              <div className="space-y-2">
                {calcRows.map((row, i) => (
                  <div key={i} className="flex items-center gap-2">
                    {i === 0 ? (
                      <span className={`w-9 text-center text-sm font-bold ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>&nbsp;</span>
                    ) : (
                      <button type="button"
                        onClick={() => updateCalcRow(i, 'op', row.op === '+' ? '-' : '+')}
                        aria-label={row.op === '-' ? 'Trocar para somar esta duração' : 'Trocar para subtrair esta duração'}
                        className={`w-9 h-9 flex-shrink-0 rounded-lg font-bold flex items-center justify-center ${row.op === '-'
                          ? (darkMode ? 'bg-red-900/40 text-red-400' : 'bg-red-50 text-red-600')
                          : (darkMode ? 'bg-emerald-900/40 text-emerald-400' : 'bg-emerald-50 text-emerald-600')}`}>
                        {row.op === '-' ? <Minus size={16} /> : <Plus size={16} />}
                      </button>
                    )}
                    <div className="flex-1 relative min-w-0">
                      <input type="number" min="0" inputMode="numeric" placeholder="0" value={row.hours}
                        aria-label={`Horas da duração ${i + 1}${i > 0 ? (row.op === '-' ? ' (subtrair)' : ' (somar)') : ''}`}
                        onChange={e => updateCalcRow(i, 'hours', e.target.value)}
                        className={`w-full rounded-lg p-2.5 pr-7 border ${darkMode ? 'bg-gray-700 border-gray-600 text-white' : 'bg-white border-slate-300'}`} />
                      <span aria-hidden="true" className={`absolute right-2.5 top-1/2 -translate-y-1/2 text-xs font-bold ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>h</span>
                    </div>
                    <div className="flex-1 relative min-w-0">
                      <input type="number" min="0" max="59" inputMode="numeric" placeholder="0" value={row.minutes}
                        aria-label={`Minutos da duração ${i + 1}${i > 0 ? (row.op === '-' ? ' (subtrair)' : ' (somar)') : ''}`}
                        onChange={e => {
                          const v = e.target.value;
                          updateCalcRow(i, 'minutes', v === '' ? '' : Math.min(59, Math.max(0, parseInt(v, 10) || 0)).toString());
                        }}
                        className={`w-full rounded-lg p-2.5 pr-10 border ${darkMode ? 'bg-gray-700 border-gray-600 text-white' : 'bg-white border-slate-300'}`} />
                      <span aria-hidden="true" className={`absolute right-2.5 top-1/2 -translate-y-1/2 text-xs font-bold ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>min</span>
                    </div>
                    {calcRows.length > 1 && (
                      <button type="button" onClick={() => removeCalcRow(i)} aria-label={`Remover duração ${i + 1}`}
                        className={`p-2 rounded-lg ${darkMode ? 'text-gray-400 hover:bg-gray-700' : 'text-slate-400 hover:bg-slate-100'}`}>
                        <X size={16} />
                      </button>
                    )}
                  </div>
                ))}
              </div>
              <div className="flex gap-2">
                <button type="button" onClick={addCalcRow}
                  className={`flex-1 py-2 rounded-lg border text-sm font-bold flex items-center justify-center gap-1.5 ${darkMode ? 'border-gray-700 text-gray-300 hover:bg-gray-700/50' : 'border-slate-200 text-slate-600 hover:bg-slate-100'}`}>
                  <Plus size={14} /> Adicionar horário
                </button>
                <button type="button" onClick={resetCalcRows}
                  className={`px-3 py-2 rounded-lg border text-sm font-bold ${darkMode ? 'border-gray-700 text-gray-400 hover:bg-gray-700/50' : 'border-slate-200 text-slate-500 hover:bg-slate-100'}`}>
                  Limpar
                </button>
              </div>
              <div className={`p-4 rounded-xl text-center ${darkMode ? 'bg-gray-900/50' : 'bg-slate-50'}`}>
                <p className={`text-xs font-bold uppercase mb-1 ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>Resultado</p>
                <p className={`text-3xl font-black ${calcSumMinutes < 0 ? (darkMode ? 'text-red-400' : 'text-red-600') : (darkMode ? 'text-emerald-400' : 'text-emerald-600')}`}>
                  {formatSignedMinutes(calcSumMinutes)}
                </p>
              </div>
            </>
          ) : calcTab === 'diff' ? (
            <>
              <p className={`text-sm ${darkMode ? 'text-gray-400' : 'text-slate-500'}`}>
                Informe o horário inicial e final para calcular a duração entre eles. Se o final for menor que o inicial, considera que passou da meia-noite.
              </p>
              <div>
                <label htmlFor="diff-start" className={`block text-xs font-bold uppercase mb-1 ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>Horário inicial</label>
                <input id="diff-start" type="time" value={diffStart} onChange={e => setDiffStart(e.target.value)}
                  className={`w-full rounded-lg p-2.5 border ${darkMode ? 'bg-gray-700 border-gray-600 text-white' : 'bg-white border-slate-300'}`} />
              </div>
              <div>
                <label htmlFor="diff-end" className={`block text-xs font-bold uppercase mb-1 ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>Horário final</label>
                <input id="diff-end" type="time" value={diffEnd} onChange={e => setDiffEnd(e.target.value)}
                  className={`w-full rounded-lg p-2.5 border ${darkMode ? 'bg-gray-700 border-gray-600 text-white' : 'bg-white border-slate-300'}`} />
              </div>
              <div className={`p-4 rounded-xl text-center ${darkMode ? 'bg-gray-900/50' : 'bg-slate-50'}`}>
                <p className={`text-xs font-bold uppercase mb-1 ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>Duração</p>
                <p className={`text-3xl font-black ${darkMode ? 'text-blue-400' : 'text-blue-600'}`}>
                  {calcDiffMinutes === null ? '–' : formatSignedMinutes(calcDiffMinutes)}
                </p>
              </div>
            </>
          ) : (
            <>
              <p className={`text-sm ${darkMode ? 'text-gray-400' : 'text-slate-500'}`}>
                Multiplique um horário por um número — útil pra calcular o total de horas de vários dias com a mesma jornada (ex: 8h48min × 20 dias).
              </p>
              <div>
                <label htmlFor="multiply-time" className={`block text-xs font-bold uppercase mb-1 ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>Horário</label>
                <input id="multiply-time" type="time" value={multiplyTime} onChange={e => setMultiplyTime(e.target.value)}
                  className={`w-full rounded-lg p-2.5 border ${darkMode ? 'bg-gray-700 border-gray-600 text-white' : 'bg-white border-slate-300'}`} />
              </div>
              <div>
                <label htmlFor="multiply-factor" className={`block text-xs font-bold uppercase mb-1 ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>Multiplicar por</label>
                <input id="multiply-factor" type="number" min="0" placeholder="Ex: 20" value={multiplyFactor}
                  onChange={e => setMultiplyFactor(e.target.value)}
                  className={`w-full rounded-lg p-2.5 border ${darkMode ? 'bg-gray-700 border-gray-600 text-white' : 'bg-white border-slate-300'}`} />
              </div>
              <div className={`p-4 rounded-xl text-center ${darkMode ? 'bg-gray-900/50' : 'bg-slate-50'}`}>
                <p className={`text-xs font-bold uppercase mb-1 ${darkMode ? 'text-gray-400' : 'text-slate-400'}`}>Resultado</p>
                <p className={`text-3xl font-black ${darkMode ? 'text-blue-400' : 'text-blue-600'}`}>
                  {calcMultiplyMinutes === null ? '–' : formatSignedMinutes(calcMultiplyMinutes)}
                </p>
              </div>
            </>
          )}
        </div>
      </div>

      {/* MAIN */}
      <div className="flex-1 p-4 md:p-8">
        <div className="max-w-6xl mx-auto space-y-6">

          {/* HEADER */}
          <div className={`p-6 rounded-2xl shadow-lg border ${darkMode ? 'bg-gray-800 border-gray-700' : 'bg-white border-slate-200'} flex flex-col md:flex-row justify-between items-center gap-4`}>
            <div className="flex items-center gap-4 min-w-0 w-full md:w-auto">
              <button onClick={() => setSidebarOpen(true)} aria-label="Abrir menu" className={`flex-shrink-0 p-2 rounded-lg ${darkMode ? 'hover:bg-gray-700' : 'hover:bg-slate-100'}`}>
                <Menu size={24} />
              </button>
              <div className={`flex-shrink-0 p-3 rounded-xl text-white ${darkMode ? 'bg-blue-600' : 'bg-indigo-600'}`}>
                <Calendar size={28} />
              </div>
              <div className="min-w-0">
                <h1 className="text-2xl font-black truncate">Controle de Ponto</h1>
                <p className={`text-sm truncate ${darkMode ? 'text-gray-400' : 'text-slate-500'}`}>
                  {currentPage === 'home' ? `Mês atual · ${entries.length} registro${entries.length !== 1 ? 's' : ''} no total` : currentPage === 'activity' ? 'Relatório de Atividades' : 'Relatórios completos'} · Sincronizado
                </p>
              </div>
            </div>
            <div className="flex items-center flex-wrap justify-center gap-3">
              <span className={`hidden sm:block text-sm font-medium ${darkMode ? 'text-gray-300' : 'text-slate-600'}`}>
                Olá, {displayName}
              </span>
              <button onClick={() => setDarkMode(!darkMode)} aria-label={darkMode ? 'Ativar modo claro' : 'Ativar modo escuro'} className={`p-2 rounded-full ${darkMode ? 'bg-gray-700 text-yellow-300' : 'bg-slate-200 text-gray-700'}`}>
                {darkMode ? <Sun size={20} /> : <Moon size={20} />}
              </button>
              <button onClick={() => window.location.reload()} aria-label="Atualizar página" className={`p-2 rounded-full ${darkMode ? 'text-gray-300' : 'text-slate-400'}`}>
                <RefreshCw size={20}/>
              </button>
              <button onClick={handleExportBackup} aria-label="Baixar backup dos registros" title="Baixar backup dos registros" className={`p-2 rounded-full ${darkMode ? 'text-gray-300 hover:bg-gray-700' : 'text-slate-500 hover:bg-slate-100'}`}>
                <Download size={20}/>
              </button>
              <button onClick={() => { if(window.confirm('Isso vai apagar PERMANENTEMENTE todos os registros de ponto salvos nesta conta. Essa ação não pode ser desfeita. Deseja continuar?')) setEntries([]); }}
                aria-label="Excluir todos os registros" title="Excluir todos os registros"
                className={`p-2 rounded-full text-red-400 ${darkMode ? 'hover:bg-red-900/30' : 'hover:bg-red-50'}`}>
                <Trash2 size={20}/>
              </button>
              <button onClick={handleSignOut} aria-label="Sair" title="Sair" className={`p-2 rounded-full ${darkMode ? 'text-gray-300 hover:bg-gray-700' : 'text-slate-500 hover:bg-slate-100'}`}>
                <LogOut size={20}/>
              </button>
            </div>
          </div>

          {loadError && (
            <div className={`p-4 rounded-2xl shadow-lg border flex flex-col md:flex-row items-start md:items-center justify-between gap-3 ${darkMode ? 'bg-red-900/20 border-red-800 text-red-200' : 'bg-red-50 border-red-200 text-red-800'}`}>
              <p className="text-sm">
                <strong>Não foi possível carregar seus registros agora.</strong> Por segurança, nada foi salvo nem alterado — a tela abaixo pode estar incompleta ou vazia até a leitura funcionar.
                <span className={`block mt-1 text-xs ${darkMode ? 'text-red-300' : 'text-red-600'}`}>Detalhe técnico: {loadError}</span>
              </p>
              <button onClick={() => setLoadRetryCount(c => c + 1)} className="px-3 py-1.5 rounded-lg bg-red-600 text-white text-sm font-bold whitespace-nowrap flex-shrink-0">
                Tentar novamente
              </button>
            </div>
          )}

          {cloudDataLoaded && localBackup && (
            <div className={`p-4 rounded-2xl shadow-lg border flex flex-col md:flex-row items-start md:items-center justify-between gap-3 ${darkMode ? 'bg-amber-900/20 border-amber-800 text-amber-200' : 'bg-amber-50 border-amber-200 text-amber-800'}`}>
              <p className="text-sm">
                Encontramos <strong>{localBackup.entries.length}</strong> registro{localBackup.entries.length !== 1 ? 's' : ''} salvo{localBackup.entries.length !== 1 ? 's' : ''} neste navegador, de antes da sincronização com a nuvem. Deseja importá-los para esta conta?
              </p>
              <div className="flex gap-2 flex-shrink-0">
                <button onClick={handleImportLocalData} className="px-3 py-1.5 rounded-lg bg-blue-600 text-white text-sm font-bold whitespace-nowrap">
                  Importar
                </button>
                <button onClick={handleDismissLocalImport} className={`px-3 py-1.5 rounded-lg border text-sm font-medium whitespace-nowrap ${darkMode ? 'border-amber-700' : 'border-amber-300'}`}>
                  Ignorar
                </button>
              </div>
            </div>
          )}

          {cloudDataLoaded && !localBackup && showBackupReminder && (
            <div className={`p-4 rounded-2xl shadow-lg border flex flex-col md:flex-row items-start md:items-center justify-between gap-3 ${darkMode ? 'bg-blue-900/20 border-blue-800 text-blue-200' : 'bg-blue-50 border-blue-200 text-blue-800'}`}>
              <p className="text-sm">
                Lembrete mensal: baixe uma cópia dos seus registros. O banco de dados não tem backup automático no plano atual.
              </p>
              <div className="flex gap-2 flex-shrink-0">
                <button onClick={handleExportBackup} className="px-3 py-1.5 rounded-lg bg-blue-600 text-white text-sm font-bold whitespace-nowrap">
                  Baixar backup agora
                </button>
                <button onClick={dismissBackupReminder} className={`px-3 py-1.5 rounded-lg border text-sm font-medium whitespace-nowrap ${darkMode ? 'border-blue-700' : 'border-blue-300'}`}>
                  Lembrar mês que vem
                </button>
              </div>
            </div>
          )}

          {renderContent()}
        </div>
      </div>
    </div>
  );
};

export default TimesheetControl;
