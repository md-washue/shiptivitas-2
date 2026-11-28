import express from 'express';
import Database from 'better-sqlite3';

const app = express();

app.use(express.json());

app.get('/', (req, res) => {
  return res.status(200).send({'message': 'SHIPTIVITY API. Read documentation to see API docs'});
});

// We are keeping one connection alive for the rest of the life application for simplicity
const db = new Database('./clients.db');

// Don't forget to close connection when server gets terminated
const closeDb = () => db.close();
process.on('SIGTERM', closeDb);
process.on('SIGINT', closeDb);

/**
 * Validate id input
 * @param {any} id
 */
const validateId = (id) => {
  if (Number.isNaN(id)) {
    return {
      valid: false,
      messageObj: {
      'message': 'Invalid id provided.',
      'long_message': 'Id can only be integer.',
      },
    };
  }
  const client = db.prepare('select * from clients where id = ? limit 1').get(id);
  if (!client) {
    return {
      valid: false,
      messageObj: {
      'message': 'Invalid id provided.',
      'long_message': 'Cannot find client with that id.',
      },
    };
  }
  return {
    valid: true,
  };
}

/**
 * Validate priority input
 * @param {any} priority
 */
const validatePriority = (priority) => {
  if (Number.isNaN(priority)) {
    return {
      valid: false,
      messageObj: {
      'message': 'Invalid priority provided.',
      'long_message': 'Priority can only be positive integer.',
      },
    };
  }
  return {
    valid: true,
  }
}

/**
 * Get all of the clients. Optional filter 'status'
 * GET /api/v1/clients?status={status} - list all clients, optional parameter status: 'backlog' | 'in-progress' | 'complete'
 */
app.get('/api/v1/clients', (req, res) => {
  const status = req.query.status;
  if (status) {
    // status can only be either 'backlog' | 'in-progress' | 'complete'
    if (status !== 'backlog' && status !== 'in-progress' && status !== 'complete') {
      return res.status(400).send({
        'message': 'Invalid status provided.',
        'long_message': 'Status can only be one of the following: [backlog | in-progress | complete].',
      });
    }
    const clients = db.prepare('select * from clients where status = ?').all(status);
    return res.status(200).send(clients);
  }
  const statement = db.prepare('select * from clients');
  const clients = statement.all();
  return res.status(200).send(clients);
});

/**
 * Get a client based on the id provided.
 * GET /api/v1/clients/{client_id} - get client by id
 */
app.get('/api/v1/clients/:id', (req, res) => {
  const id = parseInt(req.params.id , 10);
  const { valid, messageObj } = validateId(id);
  if (!valid) {
    res.status(400).send(messageObj);
  }
  return res.status(200).send(db.prepare('select * from clients where id = ?').get(id));
});

/**
 * Update client information based on the parameters provided.
 * When status is provided, the client status will be changed
 * When priority is provided, the client priority will be changed with the rest of the clients accordingly
 * Note that priority = 1 means it has the highest priority (should be on top of the swimlane).
 * No client on the same status should not have the same priority.
 * This API should return list of clients on success
 *
 * PUT /api/v1/clients/{client_id} - change the status of a client
 *    Data:
 *      status (optional): 'backlog' | 'in-progress' | 'complete',
 *      priority (optional): integer,
 *
 */
app.put('/api/v1/clients/:id', (req, res) => {
  const id = parseInt(req.params.id , 10);
  const { valid, messageObj } = validateId(id);
  if (!valid) {
    return res.status(400).send(messageObj);
  }

  let { status, priority } = req.body;
  let clients = db.prepare('select * from clients').all();
  const client = clients.find(client => client.id === id);

  /* ---------- Update code below ----------*/
  const validStatuses = ['backlog', 'in-progress', 'complete'];
  if (status !== undefined && status !== null && !validStatuses.includes(status)) {
    return res.status(400).send({
      'message': 'Invalid status provided.',
      'long_message': 'Status can only be one of the following: [backlog | in-progress | complete].',
    });
  }

  const targetStatus = status || client.status;

  if (priority !== undefined && priority !== null) {
    const parsedPriority = Number(priority);
    const priorityValidation = validatePriority(parsedPriority);
    if (!priorityValidation.valid || !Number.isInteger(parsedPriority) || parsedPriority < 1) {
      return res.status(400).send({
        'message': 'Invalid priority provided.',
        'long_message': 'Priority can only be positive integer.',
      });
    }
    priority = parsedPriority;
  }

  const hasNewPriority = priority !== undefined && priority !== null;

  // Same status and no priority change -> do nothing
  if (targetStatus === client.status && (!hasNewPriority || priority === client.priority)) {
    return res.status(200).send(clients);
  }

  const rowsToUpdate = [];

  if (targetStatus === client.status) {
    // Reorder within the same swimlane
    const sameLaneClients = clients
      .filter(c => c.status === client.status && c.id !== id)
      .sort((a, b) => a.priority - b.priority);

    const insertIndex = Math.min(priority - 1, sameLaneClients.length);
    sameLaneClients.splice(insertIndex, 0, { ...client, status: targetStatus });

    sameLaneClients.forEach((c, idx) => {
      rowsToUpdate.push({ id: c.id, status: targetStatus, priority: idx + 1 });
    });
  } else {
    // 1. Compact priorities in the old swimlane (1..n)
    const oldLaneClients = clients
      .filter(c => c.status === client.status && c.id !== id)
      .sort((a, b) => a.priority - b.priority);

    oldLaneClients.forEach((c, idx) => {
      rowsToUpdate.push({ id: c.id, status: client.status, priority: idx + 1 });
    });

    // 2. Insert into the target swimlane at the requested priority (or bottom if omitted)
    const targetLaneClients = clients
      .filter(c => c.status === targetStatus)
      .sort((a, b) => a.priority - b.priority);

    const insertIndex = hasNewPriority
      ? Math.min(priority - 1, targetLaneClients.length)
      : targetLaneClients.length;

    targetLaneClients.splice(insertIndex, 0, { ...client, status: targetStatus });

    targetLaneClients.forEach((c, idx) => {
      rowsToUpdate.push({ id: c.id, status: targetStatus, priority: idx + 1 });
    });
  }

  // Persist all priority updates atomically in SQLite
  const updateStmt = db.prepare('UPDATE clients SET status = ?, priority = ? WHERE id = ?');
  const applyUpdates = db.transaction((rows) => {
    for (const row of rows) {
      updateStmt.run(row.status, row.priority, row.id);
    }
  });
  applyUpdates(rowsToUpdate);

  clients = db.prepare('select * from clients').all();
  return res.status(200).send(clients);
});





app.listen(3001);
console.log('app running on port ', 3001);
