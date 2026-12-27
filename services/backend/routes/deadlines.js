/**
 * TaxFlow.AI — Compliance Tasks & Tax Deadlines Routes
 * Supabase: Stores all compliance tasks, deadlines, filing status, and progress
 */

const express = require('express');
const router = express.Router();
const { parseListPage, applyListPage, listPageInfo } = require('../lib/listPagination');
const { supabase, isConnected } = require('../db/supabase');
const { getOwnedClientIds, assertOwnedClient } = require('../lib/ownership');
const { getSupabaseConfigurationMessage } = require('../lib/supabaseErrors');
const { validateTaskPatch } = require('../lib/deadlinePatch');
const { isoDateOffset } = require('../lib/dateDefaults');

// --- In-Memory Fallback ---
let fallbackTasks = [
  {
    id: 'task-001', client_id: '11111111-1111-1111-1111-111111111111',
    client_name: 'Reliable Motors Pvt Ltd', form_type: 'GSTR-3B',
    due_date: isoDateOffset(7), status: 'Pending', progress: 75,
    assigned_to: 'CA Rajesh Kumar', notes: 'Missing 2 purchase invoices'
  },
  {
    id: 'task-002', client_id: '22222222-2222-2222-2222-222222222222',
    client_name: 'Dr. Ananya Roy', form_type: 'ITR-3',
    due_date: isoDateOffset(14), status: 'Docs Received', progress: 90,
    assigned_to: 'CA Priya Sharma', notes: 'Form 16 verified, bank stmt pending'
  },
  {
    id: 'task-003', client_id: '33333333-3333-3333-3333-333333333333',
    client_name: 'Apex Logistics LLP', form_type: 'GSTR-1',
    due_date: isoDateOffset(-7), status: 'Filed', progress: 100,
    assigned_to: 'CA Rajesh Kumar', notes: 'Filed on time'
  },
  {
    id: 'task-004', client_id: '11111111-1111-1111-1111-111111111111',
    client_name: 'Reliable Motors Pvt Ltd', form_type: 'GSTR-1',
    due_date: isoDateOffset(-7), status: 'Filed', progress: 100,
    assigned_to: 'CA Rajesh Kumar', notes: 'Filed on time'
  },
  {
    id: 'task-005', client_id: '33333333-3333-3333-3333-333333333333',
    client_name: 'Apex Logistics LLP', form_type: 'TDS-26Q',
    due_date: isoDateOffset(21), status: 'In Progress', progress: 60,
    assigned_to: 'CA Rajesh Kumar', notes: 'Q2 TDS return preparation in progress'
  }
];

// GET /api/v1/deadlines — Get all compliance tasks (optional filters)
router.get('/', async (req, res) => {
  try {
    const page = parseListPage(req.query);
    if (page === false) return res.status(400).json({ success: false, message: 'Invalid pagination.' });
    if (isConnected) {
      const ownedClientIds = await getOwnedClientIds(req.user.id);
      if (ownedClientIds.length === 0) {
        return res.json({ success: true, count: 0, source: 'supabase', data: [], pagination: listPageInfo(page, 0) });
      }
      const columns = page ? 'id,client_id,client_name,form_type,due_date,status,progress,assigned_to,notes,created_at,updated_at' : '*';
      let query = supabase.from('compliance_tasks').in('client_id', ownedClientIds).select(columns).order('due_date', { ascending: true });
      if (req.query.clientId) query = query.eq('client_id', req.query.clientId);
      if (req.query.status) query = query.eq('status', req.query.status);
      if (req.query.assignedTo) query = query.eq('assigned_to', req.query.assignedTo);
      const { data, error } = await applyListPage(query, page);
      if (error) throw error;
      return res.json({ success: true, count: data.length, source: 'supabase', data, pagination: listPageInfo(page, data.length) });
    }
    let tasks = fallbackTasks;
    if (req.query.clientId) tasks = tasks.filter(t => t.client_id === req.query.clientId);
    if (req.query.status) tasks = tasks.filter(t => t.status === req.query.status);
    res.json({ success: true, count: tasks.length, source: 'demo', data: tasks });
  } catch (err) {
    console.error('[Deadlines] Could not list compliance tasks:', err.message);
    const configMessage = getSupabaseConfigurationMessage(err, 'compliance tasks');
    if (configMessage) {
      return res.status(503).json({ success: false, message: configMessage });
    }
    res.status(500).json({ success: false, message: err.message });
  }
});

const { requireUuidParams, isValidUuid } = require('../middleware/validateUuid');

// GET /api/v1/deadlines/upcoming — Tasks due in next N days
router.get('/upcoming', async (req, res) => {
  try {
    const parsedDays = Number.parseInt(String(req.query.days ?? '15'), 10);
    const days = Number.isFinite(parsedDays) ? Math.min(3650, Math.max(1, parsedDays)) : 15;
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() + days);
    const cutoffStr = cutoffDate.toISOString().split('T')[0];

    if (isConnected) {
      const ownedClientIds = await getOwnedClientIds(req.user.id);
      const { data, error } = await supabase
        .from('compliance_tasks')
        .select('id,user_id,client_id,title,description,due_date,status,priority,task_type,created_at,updated_at')
        .in('client_id', ownedClientIds.length ? ownedClientIds : ['00000000-0000-0000-0000-000000000000'])
        .lte('due_date', cutoffStr)
        .neq('status', 'Filed')
        .order('due_date', { ascending: true });
      if (error) throw error;
      return res.json({ success: true, count: data.length, source: 'supabase', data });
    }
    const upcoming = fallbackTasks.filter(t => t.status !== 'Filed' && t.due_date <= cutoffStr);
    res.json({ success: true, count: upcoming.length, source: 'demo', data: upcoming });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/v1/deadlines — Create a new compliance task
router.post('/', async (req, res) => {
  try {
    const { client_id, client_name, form_type, due_date, assigned_to, notes } = req.body;
    if (!isValidUuid(client_id) || typeof form_type !== 'string' || !form_type.trim() || typeof due_date !== 'string' || !due_date.trim()) {
      return res.status(400).json({ success: false, message: 'Valid client_id, form_type, and due_date are required.' });
    }

    if (isConnected) {
      if (!(await assertOwnedClient(req.user.id, client_id))) {
        return res.status(404).json({ success: false, message: 'Client not found.' });
      }
      const { data, error } = await supabase
        .from('compliance_tasks')
        .insert([{ client_id, client_name, form_type, due_date, assigned_to, notes, status: 'Pending', progress: 0 }])
        .select().single();
      if (error) throw error;
      return res.status(201).json({ success: true, source: 'supabase', data });
    }

    const newTask = {
      id: `task_${Date.now()}`, client_id, client_name, form_type, due_date,
      assigned_to, notes, status: 'Pending', progress: 0, created_at: new Date().toISOString()
    };
    fallbackTasks.push(newTask);
    res.status(201).json({ success: true, source: 'demo', data: newTask });
  } catch (err) {
    console.error('[Deadlines] POST / error:', err.message);
    res.status(500).json({ success: false, message: 'Could not create compliance task.' });
  }
});

// PATCH /api/v1/deadlines/:id — Update progress/status of a task
router.patch('/:id', requireUuidParams('id'), async (req, res) => {
  try {
    let updates;
    try {
      updates = validateTaskPatch(req.body);
    } catch (validationError) {
      return res.status(400).json({ success: false, message: validationError.message });
    }

    if (isConnected) {
      const ownedClientIds = await getOwnedClientIds(req.user.id);
      const { data, error } = await supabase
        .from('compliance_tasks').update(updates).eq('id', req.params.id).in('client_id', ownedClientIds.length ? ownedClientIds : ['00000000-0000-0000-0000-000000000000']).select().maybeSingle();
      if (error) throw error;
      if (!data) return res.status(404).json({ success: false, message: 'Task not found.' });
      return res.json({ success: true, source: 'supabase', data });
    }
    const idx = fallbackTasks.findIndex(t => t.id === req.params.id);
    if (idx === -1) return res.status(404).json({ success: false, message: 'Task not found' });
    fallbackTasks[idx] = { ...fallbackTasks[idx], ...updates };
    res.json({ success: true, source: 'demo', data: fallbackTasks[idx] });
  } catch (err) {
    console.error('[Deadlines] PATCH /:id error:', err.message);
    res.status(500).json({ success: false, message: 'Could not update compliance task.' });
  }
});

// GET /api/v1/deadlines/summary — Dashboard summary counts
router.get('/summary', async (req, res) => {
  try {
    const getCount = (arr, status) => arr.filter(t => t.status === status).length;

    if (isConnected) {
      const { data, error } = await supabase.rpc('get_deadlines_summary', {
        p_user_id: req.user.id,
      });
      if (error) throw error;
      const summary = Array.isArray(data) ? data[0] : data;
      return res.json({
        success: true, source: 'supabase',
        data: {
          total: Number(summary?.total || 0),
          pending: Number(summary?.pending || 0),
          inProgress: Number(summary?.in_progress || 0),
          docsReceived: Number(summary?.docs_received || 0),
          filed: Number(summary?.filed || 0)
        }
      });
    }

    res.json({
      success: true, source: 'demo',
      data: {
        total: fallbackTasks.length,
        pending: getCount(fallbackTasks, 'Pending'),
        inProgress: getCount(fallbackTasks, 'In Progress'),
        docsReceived: getCount(fallbackTasks, 'Docs Received'),
        filed: getCount(fallbackTasks, 'Filed')
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
