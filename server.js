const express = require('express');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const crypto = require('crypto');
const webpush = require('web-push');

const app = express();

// CORS configurado correctamente
app.use(cors({
  origin: function(origin, callback) {
    callback(null, true);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(express.json());

// Clave secreta para JWT: se define como variable de entorno, nunca en el código
const SECRET_KEY = process.env.JWT_SECRET;
if (!SECRET_KEY) {
  console.error('❌ Falta la variable de entorno JWT_SECRET. El servidor no puede iniciar.');
  process.exit(1);
}

// Fecha de hoy en Chile (AAAA-MM-DD)
const todayInChile = () =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Santiago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());

// Pool de conexiones a MySQL
const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0
});

// ============ MIEMBROS DE LA FAMILIA ============

// Cada familia tiene su propia lista de integrantes, en la tabla family_members.
// is_parent marca a los adultos: crean tareas y administran la familia.
const MAX_MEMBERS = 12;

const listMembers = async (familyId, db = pool) => {
  const [rows] = await db.query(
    'SELECT member_key, name, is_parent FROM family_members WHERE family_id = ? ORDER BY id',
    [familyId]
  );
  return rows;
};

const newMemberKey = () => `m${crypto.randomBytes(6).toString('hex')}`;

const cleanName = (value) => String(value || '').trim().replace(/\s+/g, ' ');
const sameName = (a, b) => a.localeCompare(b, 'es', { sensitivity: 'base' }) === 0;
const isEmail = (value) => value.length <= 190 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

// Error que se le puede mostrar a la persona tal como está
const userError = (message, status = 400) => Object.assign(new Error(message), { status });

const checkName = (name) => {
  if (!name || name.length > 30) throw userError('Escribe un nombre de hasta 30 letras');
};
const checkEmail = async (conn, email, ownId) => {
  if (!isEmail(email)) throw userError('Escribe un correo válido');
  const [rows] = await conn.query('SELECT id FROM users WHERE email = ?', [email]);
  if (rows.some(u => String(u.id) !== String(ownId))) {
    throw userError('Ese correo ya tiene una cuenta. Usa otro.');
  }
};
const checkPassword = (password) => {
  if (password.length < 8) throw userError('La contraseña debe tener al menos 8 caracteres');
};

const createAccount = async (conn, { familyId, member, isParent, email, password }) => {
  await checkEmail(conn, email);
  checkPassword(password);
  const [created] = await conn.query(
    'INSERT INTO users (email, password_hash, role, family_id) VALUES (?, ?, ?, ?)',
    [email, await bcrypt.hash(password, 10), isParent ? 'padre' : 'miembro', familyId]
  );
  await conn.query(
    'INSERT INTO member_accounts (user_id, family_id, member_key) VALUES (?, ?, ?)',
    [created.insertId, familyId, member]
  );
  return created.insertId;
};

// Hace todos los cambios o ninguno, y responde el error si algo falla.
// afterCommit (opcional) corre solo si todo quedó guardado.
const inTransaction = (label, work, afterCommit) => async (req, res) => {
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    const result = await work(req, conn);
    await conn.commit();
    res.json(result);
    if (afterCommit) afterCommit(req);
  } catch (error) {
    if (conn) await conn.rollback().catch(() => {});
    if (!error.status) console.error(`${label} error:`, error);
    res.status(error.status || 500).json({
      error: error.status ? error.message : 'No se pudo guardar. Intenta de nuevo.'
    });
  } finally {
    if (conn) conn.release();
  }
};

// Puntos por dificultad de la tarea
const pointsFor = (difficulty) => {
  const d = String(difficulty || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (d === 'dificil') return 30;
  if (d === 'media') return 20;
  return 10;
};

const toMember = (value) => String(value || '').trim().toLowerCase();

const initDatabase = async () => {
  // Une cada cuenta con una persona de la familia
  await pool.query(`
    CREATE TABLE IF NOT EXISTS member_accounts (
      user_id BIGINT NOT NULL PRIMARY KEY,
      family_id BIGINT NOT NULL,
      member_key VARCHAR(20) NOT NULL,
      UNIQUE KEY one_account_per_member (family_id, member_key)
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS family_members (
      id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      family_id BIGINT NOT NULL,
      member_key VARCHAR(20) NOT NULL,
      name VARCHAR(60) NOT NULL,
      is_parent TINYINT NOT NULL DEFAULT 0,
      UNIQUE KEY one_key_per_family (family_id, member_key)
    ) CHARACTER SET utf8mb4
  `);
  // Las familias anteriores a esta tabla conservan sus cuatro integrantes
  const [older] = await pool.query(`
    SELECT DISTINCT family_id FROM member_accounts
    WHERE family_id NOT IN (SELECT family_id FROM family_members)
  `);
  for (const { family_id } of older) {
    await pool.query(
      'INSERT IGNORE INTO family_members (family_id, member_key, name, is_parent) VALUES ?',
      [[
        [family_id, 'papa', 'Papá', 1],
        [family_id, 'mama', 'Mamá', 1],
        [family_id, 'victoria', 'Victoria', 0],
        [family_id, 'barbara', 'Bárbara', 0]
      ]]
    );
  }
  // Invitaciones de un solo uso para familias nuevas (se guarda solo la huella del código)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS family_invites (
      code_hash CHAR(64) NOT NULL PRIMARY KEY,
      expires_at DATETIME NOT NULL,
      used_at DATETIME NULL,
      family_id BIGINT NULL
    )
  `);
  // Premios que se canjean por puntos, y los canjes pedidos
  await pool.query(`
    CREATE TABLE IF NOT EXISTS rewards (
      id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      family_id BIGINT NOT NULL,
      name VARCHAR(80) NOT NULL,
      cost INT NOT NULL,
      KEY by_family (family_id)
    ) CHARACTER SET utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS reward_requests (
      id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      family_id BIGINT NOT NULL,
      member_key VARCHAR(20) NOT NULL,
      reward_name VARCHAR(80) NOT NULL,
      cost INT NOT NULL,
      status VARCHAR(10) NOT NULL DEFAULT 'pending',
      KEY by_family (family_id)
    ) CHARACTER SET utf8mb4
  `);
  // Nombres de tareas que escribió cada familia, para sugerirlos la próxima vez.
  // La comparación ignora tildes y mayúsculas, así no se repiten.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS family_task_names (
      id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      family_id BIGINT NOT NULL,
      name VARCHAR(80) NOT NULL,
      UNIQUE KEY one_name_per_family (family_id, name)
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);
  // Puntos ganados con tareas repetidas que después se eliminaron
  await pool.query(`
    CREATE TABLE IF NOT EXISTS saved_points (
      family_id BIGINT NOT NULL,
      member_key VARCHAR(20) NOT NULL,
      points INT NOT NULL DEFAULT 0,
      PRIMARY KEY (family_id, member_key)
    )
  `);
  // assigned_to debe aceptar a cualquier integrante, no solo una lista fija
  const [[column]] = await pool.query(`
    SELECT DATA_TYPE AS type, CHARACTER_MAXIMUM_LENGTH AS size
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tasks' AND COLUMN_NAME = 'assigned_to'
  `);
  if (column && (column.type === 'enum' || Number(column.size) < 20)) {
    await pool.query('ALTER TABLE tasks MODIFY assigned_to VARCHAR(50) NOT NULL');
  }
  // Guarda para cuándo es una tarea de una sola vez
  await pool.query(`
    CREATE TABLE IF NOT EXISTS task_due_dates (
      task_id BIGINT NOT NULL PRIMARY KEY,
      due_date DATE NOT NULL
    )
  `);
  // Guarda en qué momento del día se hace una tarea
  await pool.query(`
    CREATE TABLE IF NOT EXISTS task_day_parts (
      task_id BIGINT NOT NULL PRIMARY KEY,
      day_part VARCHAR(10) NOT NULL
    )
  `);
  // Celulares y computadores donde cada persona activó los avisos
  await pool.query(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint_hash CHAR(64) NOT NULL PRIMARY KEY,
      user_id BIGINT NOT NULL,
      endpoint TEXT NOT NULL,
      p256dh VARCHAR(255) NOT NULL,
      auth VARCHAR(255) NOT NULL,
      KEY by_user (user_id)
    )
  `);
  // Llaves con que el servidor firma los avisos: se crean una sola vez
  await pool.query(`
    CREATE TABLE IF NOT EXISTS push_keys (
      id TINYINT NOT NULL PRIMARY KEY,
      public_key VARCHAR(255) NOT NULL,
      private_key VARCHAR(255) NOT NULL
    )
  `);
  // Días en que ya se envió el recordatorio diario, para no repetirlo
  await pool.query(`
    CREATE TABLE IF NOT EXISTS reminder_days (
      day DATE NOT NULL PRIMARY KEY
    )
  `);
  const created = webpush.generateVAPIDKeys();
  await pool.query(
    'INSERT IGNORE INTO push_keys (id, public_key, private_key) VALUES (1, ?, ?)',
    [created.publicKey, created.privateKey]
  );
  const [[keys]] = await pool.query('SELECT public_key, private_key FROM push_keys WHERE id = 1');
  pushPublicKey = keys.public_key;
  webpush.setVapidDetails(APP_URL, keys.public_key, keys.private_key);
};

// ============ AVISOS AL CELULAR ============

const APP_URL = process.env.APP_URL || 'https://misioncasa.cl';
let pushPublicKey = null;

// Solo se envían avisos a los servicios oficiales de los navegadores
const PUSH_HOSTS = [
  'fcm.googleapis.com',
  'push.apple.com',
  'push.services.mozilla.com',
  'notify.windows.com'
];
const isPushEndpoint = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.port &&
      PUSH_HOSTS.some(h => url.hostname === h || url.hostname.endsWith(`.${h}`));
  } catch {
    return false;
  }
};

const hashOf = (text) => crypto.createHash('sha256').update(text).digest('hex');

// Envía un aviso a los equipos indicados y olvida los que ya no existen
const sendPush = async (subscriptions, message, hours = 24) => {
  await Promise.all(subscriptions.map(async (sub) => {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        JSON.stringify(message),
        { TTL: hours * 60 * 60, urgency: 'high', timeout: 10000 }
      );
    } catch (error) {
      if (error.statusCode === 404 || error.statusCode === 410) {
        await pool.query('DELETE FROM push_subscriptions WHERE endpoint_hash = ?', [hashOf(sub.endpoint)])
          .catch(e => console.error('Push cleanup error:', e.message));
      } else {
        console.error('Push error:', error.statusCode || error.message);
      }
    }
  }));
};

// Avisa a personas de una familia. Si falla, solo queda registrado.
const notifyMembers = async (familyId, memberKeys, message, hours) => {
  if (memberKeys.length === 0) return;
  try {
    const [subscriptions] = await pool.query(`
      SELECT p.endpoint, p.p256dh, p.auth
      FROM push_subscriptions p
      JOIN member_accounts m ON m.user_id = p.user_id
      WHERE m.family_id = ? AND m.member_key IN (?)
    `, [familyId, memberKeys]);
    await sendPush(subscriptions, message, hours);
  } catch (error) {
    console.error('Notify error:', error.message);
  }
};

// Avisa al dueño del servicio, en los equipos donde activó los avisos
const notifyOwner = async (message) => {
  if (!OWNER_EMAIL) return;
  try {
    const [subscriptions] = await pool.query(`
      SELECT p.endpoint, p.p256dh, p.auth
      FROM push_subscriptions p
      JOIN users u ON u.id = p.user_id
      WHERE LOWER(u.email) = ?
    `, [OWNER_EMAIL]);
    await sendPush(subscriptions, message, 72);
  } catch (error) {
    console.error('Notify owner error:', error.message);
  }
};

// Momentos del día en que se puede hacer una tarea. 'any' = cuando quieras
const DAY_PARTS = ['morning', 'afternoon', 'evening', 'any'];

const DAY_NAMES = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

// "para hoy", "para el jueves 31 de diciembre", "cada jueves y sábado"
const describeWhen = (recurrence, customDays, dueDate) => {
  if (recurrence === 'daily') return 'todos los días';
  if (recurrence === 'weekly') {
    const names = [1, 2, 3, 4, 5, 6, 0].filter(d => customDays.includes(d)).map(d => DAY_NAMES[d]);
    if (names.length === 7) return 'todos los días';
    return names.length === 1
      ? `cada ${names[0]}`
      : `cada ${names.slice(0, -1).join(', ')} y ${names[names.length - 1]}`;
  }
  if (!dueDate || dueDate === todayInChile()) return 'para hoy';
  const text = new Intl.DateTimeFormat('es-CL', {
    timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long'
  }).format(new Date(`${dueDate}T00:00:00Z`));
  return `para el ${text.replace(',', '')}`;
};

// ============ RUTAS DE PRUEBA ============

app.get('/', (req, res) => {
  res.json({ 
    message: '✅ FamilyHub API está funcionando',
    timestamp: new Date().toISOString(),
    version: '2.8.0'
  });
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok', database: 'connected' });
});

// ============ AUTENTICACIÓN ============

// Registro público cerrado: las cuentas las crean los padres en la pestaña Familia
app.post('/api/auth/signup', (req, res) => {
  res.status(403).json({ error: 'El registro es solo con invitación.' });
});

// Login - Iniciar sesión
app.post('/api/auth/login', async (req, res) => {
  try {
    const { password } = req.body;
    const email = String(req.body.email || '').trim();
    
    if (!email || !password) {
      return res.status(400).json({ error: 'Email y contraseña requeridos' });
    }
    
    const conn = await pool.getConnection();
    
    try {
      const [rows] = await conn.query(
        'SELECT id, password_hash, role, family_id FROM users WHERE email = ?',
        [email]
      );
      
      if (rows.length === 0) {
        return res.status(401).json({ error: 'Usuario no encontrado' });
      }
      
      const user = rows[0];
      const validPassword = await bcrypt.compare(password, user.password_hash);
      
      if (!validPassword) {
        return res.status(401).json({ error: 'Contraseña incorrecta' });
      }
      
      const token = jwt.sign(
        { userId: user.id, email, role: user.role, familyId: user.family_id },
        SECRET_KEY,
        { expiresIn: '30d' }
      );
      
      res.json({ 
        success: true, 
        token, 
        userId: user.id, 
        familyId: user.family_id,
        role: user.role
      });
    } finally {
      conn.release();
    }
  } catch (error) {
    console.error('Login error:', error);
    res.status(400).json({ error: error.message });
  }
});

// Registro de una familia nueva, con el enlace de invitación
app.post('/api/auth/join', inTransaction('Join', async (req, conn) => {
  const name = cleanName(req.body.name);
  const familyName = cleanName(req.body.familyName).slice(0, 60);
  const email = String(req.body.email || '').trim().toLowerCase();
  const codeHash = hashOf(String(req.body.code || ''));

  checkName(name);
  const [used] = await conn.query(
    'UPDATE family_invites SET used_at = NOW() WHERE code_hash = ? AND used_at IS NULL AND expires_at > NOW()',
    [codeHash]
  );
  if (used.affectedRows !== 1) {
    throw userError('Esta invitación ya se usó o venció. Pide una nueva.');
  }

  req.newFamilyName = familyName || `Familia de ${name}`;
  const [family] = await conn.query('INSERT INTO families (name) VALUES (?)', [req.newFamilyName]);
  const familyId = family.insertId;
  const member = newMemberKey();
  await conn.query(
    'INSERT INTO family_members (family_id, member_key, name, is_parent) VALUES (?, ?, ?, 1)',
    [familyId, member, name]
  );
  const userId = await createAccount(conn, {
    familyId, member, isParent: true, email, password: String(req.body.password || '')
  });
  await conn.query('UPDATE family_invites SET family_id = ? WHERE code_hash = ?', [familyId, codeHash]);

  const token = jwt.sign({ userId, email, role: 'padre', familyId }, SECRET_KEY, { expiresIn: '30d' });
  return { success: true, token, userId, familyId };
}, (req) => notifyOwner({
  title: 'Nueva familia en Misión Casa',
  body: `Acaba de entrar: ${req.newFamilyName}`
})));

// ============ MIDDLEWARE DE AUTENTICACIÓN ============

const verifyToken = (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) {
    return res.status(401).json({ error: 'Token requerido' });
  }
  
  try {
    const decoded = jwt.verify(token, SECRET_KEY);
    req.user = decoded;
    next();
  } catch (error) {
    res.status(401).json({ error: 'Token inválido o expirado' });
  }
};

// Averigua qué persona de la familia es la cuenta que hace la solicitud
const loadMember = async (req, res, next) => {
  try {
    const { userId, familyId } = req.user;
    const findMember = async () => {
      const [rows] = await pool.query(`
        SELECT f.member_key, f.name, f.is_parent, u.email
        FROM member_accounts m
        JOIN family_members f ON f.family_id = m.family_id AND f.member_key = m.member_key
        JOIN users u ON u.id = m.user_id
        WHERE m.user_id = ? AND m.family_id = ?
      `, [userId, familyId]);
      return rows[0];
    };

    let member = await findMember();
    if (!member) {
      // La cuenta original de una familia antigua, sin cuentas personales, es Papá
      const [linked] = await pool.query(
        'SELECT COUNT(*) AS total FROM member_accounts WHERE family_id = ?',
        [familyId]
      );
      if (Number(linked[0].total) === 0) {
        await pool.query(
          'INSERT IGNORE INTO member_accounts (user_id, family_id, member_key) VALUES (?, ?, ?)',
          [userId, familyId, 'papa']
        );
        await pool.query(
          'INSERT IGNORE INTO family_members (family_id, member_key, name, is_parent) VALUES (?, ?, ?, 1)',
          [familyId, 'papa', 'Papá']
        );
        member = await findMember();
      }
    }
    if (!member) {
      return res.status(403).json({ error: 'Esta cuenta no está asociada a nadie de la familia' });
    }

    req.member = member.member_key;
    req.memberName = member.name;
    req.isParent = !!member.is_parent;
    // Solo el dueño del servicio puede invitar a otras familias
    req.isOwner = !!OWNER_EMAIL && member.email.toLowerCase() === OWNER_EMAIL;
    next();
  } catch (error) {
    console.error('Load member error:', error);
    res.status(500).json({ error: 'No se pudo verificar la cuenta' });
  }
};

const OWNER_EMAIL = String(process.env.OWNER_EMAIL || '').trim().toLowerCase();

const parentsOnly = (req, res, next) => {
  if (!req.isParent) {
    return res.status(403).json({ error: 'Solo los adultos de la familia pueden hacer esto' });
  }
  next();
};

const auth = [verifyToken, loadMember];

// ============ FAMILIA ============

// GET quién soy
app.get('/api/me', auth, (req, res) => {
  res.json({
    member: req.member,
    name: req.memberName,
    isParent: req.isParent,
    isOwner: req.isOwner,
    email: req.user.email
  });
});

// GET integrantes de la familia (los correos, solo para los adultos)
app.get('/api/family/members', auth, async (req, res) => {
  try {
    const { familyId } = req.user;
    const [accounts] = await pool.query(`
      SELECT m.member_key, u.email
      FROM member_accounts m
      JOIN users u ON u.id = m.user_id
      WHERE m.family_id = ?
    `, [familyId]);
    const emails = new Map(accounts.map(a => [a.member_key, a.email]));

    res.json((await listMembers(familyId)).map(m => ({
      member: m.member_key,
      name: m.name,
      isParent: !!m.is_parent,
      ...(req.isParent ? { email: emails.get(m.member_key) || null } : {})
    })));
  } catch (error) {
    console.error('Get members error:', error);
    res.status(500).json({ error: 'No se pudo cargar la familia' });
  }
});

// Bloquea la familia mientras se edita, para que dos cambios a la vez no se crucen
const lockFamily = (conn, familyId) =>
  conn.query('SELECT id FROM families WHERE id = ? FOR UPDATE', [familyId]);

// POST agregar una persona. La cuenta (correo y contraseña) es opcional.
app.post('/api/family/members', auth, parentsOnly, inTransaction('Add member', async (req, conn) => {
  const { familyId } = req.user;
  const name = cleanName(req.body.name);
  const isParent = req.body.isParent === true;
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');

  checkName(name);
  await lockFamily(conn, familyId);
  const members = await listMembers(familyId, conn);
  if (members.length >= MAX_MEMBERS) throw userError(`Una familia puede tener hasta ${MAX_MEMBERS} personas`);
  if (members.some(m => sameName(m.name, name))) throw userError(`Ya hay alguien que se llama ${name}`);

  const member = newMemberKey();
  await conn.query(
    'INSERT INTO family_members (family_id, member_key, name, is_parent) VALUES (?, ?, ?, ?)',
    [familyId, member, name, isParent ? 1 : 0]
  );
  if (email || password) await createAccount(conn, { familyId, member, isParent, email, password });
  return { success: true, member, name, email: email || null };
}));

// PUT cambiar el nombre, el correo o la contraseña de una persona, o crearle su cuenta
app.put('/api/family/members/:member', auth, parentsOnly, inTransaction('Save member', async (req, conn) => {
  const { familyId } = req.user;
  const key = toMember(req.params.member);
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');

  await lockFamily(conn, familyId);
  const members = await listMembers(familyId, conn);
  const person = members.find(m => m.member_key === key);
  if (!person) throw userError('Esa persona ya no está en la familia', 404);

  const [accounts] = await conn.query(
    'SELECT user_id FROM member_accounts WHERE family_id = ? AND member_key = ?',
    [familyId, key]
  );
  const accountId = accounts[0]?.user_id;
  if (accountId && person.is_parent && key !== req.member) {
    throw userError('Cada adulto cambia solo su propia cuenta', 403);
  }

  const name = req.body.name === undefined ? person.name : cleanName(req.body.name);
  checkName(name);
  if (members.some(m => m.member_key !== key && sameName(m.name, name))) {
    throw userError(`Ya hay alguien que se llama ${name}`);
  }
  await conn.query(
    'UPDATE family_members SET name = ? WHERE family_id = ? AND member_key = ?',
    [name, familyId, key]
  );

  if (!accountId) {
    if (email || password) {
      await createAccount(conn, { familyId, member: key, isParent: !!person.is_parent, email, password });
    }
  } else {
    if (email) {
      await checkEmail(conn, email, accountId);
      await conn.query('UPDATE users SET email = ? WHERE id = ? AND family_id = ?', [email, accountId, familyId]);
    }
    if (password) {
      checkPassword(password);
      await conn.query(
        'UPDATE users SET password_hash = ? WHERE id = ? AND family_id = ?',
        [await bcrypt.hash(password, 10), accountId, familyId]
      );
    }
  }
  return { success: true, member: key, name, email: email || null };
}));

// DELETE quitar a una persona, con sus tareas, puntos y cuenta
app.delete('/api/family/members/:member', auth, parentsOnly, inTransaction('Delete member', async (req, conn) => {
  const { familyId } = req.user;
  const key = toMember(req.params.member);
  if (key === req.member) throw userError('No puedes quitarte a ti mismo de la familia');

  await lockFamily(conn, familyId);
  const person = (await listMembers(familyId, conn)).find(m => m.member_key === key);
  if (!person) throw userError('Esa persona ya no está en la familia', 404);
  const [accounts] = await conn.query(
    'SELECT user_id FROM member_accounts WHERE family_id = ? AND member_key = ?',
    [familyId, key]
  );
  const accountId = accounts[0]?.user_id;
  if (accountId && person.is_parent) throw userError('No puedes quitar a otro adulto que ya tiene cuenta', 403);

  const [tasks] = await conn.query(
    'SELECT id FROM tasks WHERE family_id = ? AND LOWER(assigned_to) = ?',
    [familyId, key]
  );
  if (tasks.length > 0) {
    const ids = tasks.map(t => t.id);
    await conn.query('DELETE FROM task_states WHERE task_id IN (?)', [ids]);
    await conn.query('DELETE FROM task_due_dates WHERE task_id IN (?)', [ids]);
    await conn.query('DELETE FROM task_day_parts WHERE task_id IN (?)', [ids]);
    await conn.query('DELETE FROM tasks WHERE id IN (?)', [ids]);
  }
  if (accountId) {
    await conn.query('DELETE FROM push_subscriptions WHERE user_id = ?', [accountId]);
    await conn.query('DELETE FROM member_accounts WHERE user_id = ?', [accountId]);
    // La fila queda sin datos personales: eventos y gastos de la familia pueden apuntar a ella
    await conn.query(
      'UPDATE users SET email = ?, password_hash = ? WHERE id = ? AND family_id = ?',
      [`eliminado-${accountId}@invalid`, '-', accountId, familyId]
    );
  }
  await conn.query('DELETE FROM reward_requests WHERE family_id = ? AND member_key = ?', [familyId, key]);
  await conn.query('DELETE FROM saved_points WHERE family_id = ? AND member_key = ?', [familyId, key]);
  await conn.query('DELETE FROM family_members WHERE family_id = ? AND member_key = ?', [familyId, key]);
  return { success: true };
}));

// POST crear una invitación para otra familia: sirve una vez y dura 14 días
app.post('/api/invites', auth, async (req, res) => {
  if (!req.isOwner) return res.status(403).json({ error: 'No tienes permiso para invitar familias' });
  try {
    const code = crypto.randomBytes(18).toString('base64url');
    await pool.query(
      'INSERT INTO family_invites (code_hash, expires_at) VALUES (?, NOW() + INTERVAL 14 DAY)',
      [hashOf(code)]
    );
    res.json({ success: true, link: `${APP_URL}/?invitacion=${code}` });
  } catch (error) {
    console.error('Invite error:', error);
    res.status(500).json({ error: 'No se pudo crear la invitación' });
  }
});

// GET familias que entraron con una invitación, la más reciente primero
app.get('/api/families', auth, async (req, res) => {
  if (!req.isOwner) return res.status(403).json({ error: 'No tienes permiso para ver las familias' });
  try {
    const [families] = await pool.query(`
      SELECT f.id, f.name, UNIX_TIMESTAMP(i.used_at) AS joined
      FROM family_invites i
      JOIN families f ON f.id = i.family_id
      WHERE i.used_at IS NOT NULL
      ORDER BY i.used_at DESC, f.id DESC
    `);
    res.json(families.map(f => ({
      id: f.id, name: f.name, joinedAt: new Date(Number(f.joined) * 1000).toISOString()
    })));
  } catch (error) {
    console.error('Get families error:', error);
    res.status(500).json({ error: 'No se pudieron cargar las familias' });
  }
});

// ============ ACTIVAR AVISOS ============

app.get('/api/push/key', auth, (req, res) => {
  res.json({ publicKey: pushPublicKey });
});

// POST guardar este equipo para la persona que inició sesión
app.post('/api/push/subscribe', auth, async (req, res) => {
  try {
    const { endpoint, keys } = req.body.subscription || {};
    const p256dh = keys?.p256dh;
    const authKey = keys?.auth;
    const isKey = (k) => typeof k === 'string' && /^[\w-]{16,200}=*$/.test(k);
    if (typeof endpoint !== 'string' || endpoint.length > 2000 || !isPushEndpoint(endpoint) ||
        !isKey(p256dh) || !isKey(authKey)) {
      return res.status(400).json({ error: 'Este navegador no permite recibir avisos' });
    }

    // Si otra persona usaba este equipo, los avisos pasan a quien entró ahora
    await pool.query(`
      INSERT INTO push_subscriptions (endpoint_hash, user_id, endpoint, p256dh, auth)
      VALUES (?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), p256dh = VALUES(p256dh), auth = VALUES(auth)
    `, [hashOf(endpoint), req.user.userId, endpoint, p256dh, authKey]);

    res.json({ success: true });

    // Aviso de bienvenida: confirma que llegan a este equipo
    if (req.body.welcome) {
      sendPush([{ endpoint, p256dh, auth: authKey }], {
        title: 'Avisos activados',
        body: 'Aquí te avisaremos de tus tareas.'
      });
    }
  } catch (error) {
    console.error('Subscribe error:', error);
    res.status(500).json({ error: 'No se pudieron activar los avisos' });
  }
});

app.post('/api/push/unsubscribe', auth, async (req, res) => {
  try {
    await pool.query(
      'DELETE FROM push_subscriptions WHERE endpoint_hash = ? AND user_id = ?',
      [hashOf(String(req.body.endpoint || '')), req.user.userId]
    );
    res.json({ success: true });
  } catch (error) {
    console.error('Unsubscribe error:', error);
    res.status(500).json({ error: 'No se pudieron desactivar los avisos' });
  }
});

// ============ TAREAS ============

// Una tarea diaria o semanal tiene un estado por día.
// Una tarea única conserva su último estado, para no volver a pendiente ni sumar dos veces.
const isRecurring = (task) => ['daily', 'weekly'].includes(task.recurrence);

// Las fechas se manejan como texto AAAA-MM-DD, para que no se corran de día
const addDays = (date, days) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

const isValidDate = (value) =>
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  !isNaN(new Date(`${value}T00:00:00Z`)) &&
  addDays(value, 0) === value;

// Días de la semana en que toca la tarea: 0 = domingo ... 6 = sábado
const weekDaysOf = (task) => {
  let days = task.custom_days;
  if (typeof days === 'string') {
    try { days = JSON.parse(days); } catch { days = []; }
  }
  return Array.isArray(days) ? days : [];
};

// Una tarea semanal sin días elegidos toca todos los días
const isScheduledOn = (task, date) => {
  if (task.recurrence !== 'weekly') return true;
  const days = weekDaysOf(task);
  return days.length === 0 || days.includes(new Date(`${date}T00:00:00Z`).getUTCDay());
};

const nextDateOf = (task, today) => {
  if (!isRecurring(task)) return task.due_date || today;
  let date = today;
  while (!isScheduledOn(task, date)) date = addDays(date, 1);
  return date;
};

// Tareas de hoy y próximas de una familia (is_today las distingue)
const listTasks = async (familyId, today) => {
  const [tasks] = await pool.query(`
    SELECT t.*,
           COALESCE(ts.status, 'pending') AS status,
           ts.started_at,
           ts.completed_at,
           DATE_FORMAT(ts.date, '%Y-%m-%d') AS state_date,
           DATE_FORMAT(dd.due_date, '%Y-%m-%d') AS due_date,
           dp.day_part
    FROM tasks t
    LEFT JOIN task_due_dates dd ON dd.task_id = t.id
    LEFT JOIN task_day_parts dp ON dp.task_id = t.id
    LEFT JOIN task_states ts ON ts.task_id = t.id
      AND ts.date = IF(t.recurrence IN ('daily', 'weekly'), ?,
                       (SELECT MAX(x.date) FROM task_states x WHERE x.task_id = t.id))
    WHERE t.family_id = ?
    ORDER BY t.assigned_to, t.title
  `, [today, familyId]);

  // Las tareas únicas completadas se ven solo el día en que se completaron
  return tasks
    .filter(t => isRecurring(t) || t.status !== 'completed' || t.state_date >= today)
    .map(t => {
      const nextDate = nextDateOf(t, today);
      const doneEarly = !isRecurring(t) && t.status === 'completed';
      return {
        ...t,
        custom_days: weekDaysOf(t),
        next_date: nextDate,
        is_today: nextDate <= today || doneEarly,
        is_overdue: nextDate < today && t.status !== 'completed'
      };
    });
};

app.get('/api/tasks/today', auth, async (req, res) => {
  try {
    res.json(await listTasks(req.user.familyId, todayInChile()));
  } catch (error) {
    console.error('Get tasks error:', error);
    res.status(400).json({ error: error.message });
  }
});

// ============ RECORDATORIO DIARIO ============

// Un solo aviso al día por persona, con lo de hoy y lo que viene.
// Si el servidor estaba dormido a las 8, lo envía al despertar, hasta las 20.
const REMINDER_FROM = 8;
const REMINDER_UNTIL = 20;
const REMINDER_DAYS_AHEAD = 7;

const hourInChile = () => Number(new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Santiago', hour: '2-digit', hourCycle: 'h23'
}).format(new Date()));

// "Hacer la cama, Barrer y 2 más"
const joinTitles = (tasks) => {
  const titles = tasks.map(t => t.title);
  if (titles.length > 3) return `${titles.slice(0, 2).join(', ')} y ${titles.length - 2} más`;
  return titles.length < 2
    ? titles.join('')
    : `${titles.slice(0, -1).join(', ')} y ${titles[titles.length - 1]}`;
};

// null si la persona no tiene nada que recordar
const buildReminder = (tasks, today) => {
  const pending = tasks.filter(t => t.status !== 'completed');
  const now = pending.filter(t => t.next_date <= today);
  // Las semanales se anuncian el día antes; las de una vez, cada día de la última semana.
  // Las diarias no se anuncian: ya aparecen en lo de hoy.
  const next = pending
    .filter(t => t.next_date > today &&
      t.next_date <= addDays(today, isRecurring(t) ? 1 : REMINDER_DAYS_AHEAD))
    .sort((a, b) => a.next_date.localeCompare(b.next_date));
  if (now.length === 0 && next.length === 0) return null;

  const lines = [];
  if (now.length > 0) lines.push(`Hoy: ${joinTitles(now)}`);
  const dates = [...new Set(next.map(t => t.next_date))];
  for (const date of dates.slice(0, 2)) {
    const label = date === addDays(today, 1)
      ? 'Mañana'
      : `El ${DAY_NAMES[new Date(`${date}T00:00:00Z`).getUTCDay()]}`;
    lines.push(`${label}: ${joinTitles(next.filter(t => t.next_date === date))}`);
  }
  const later = next.filter(t => dates.indexOf(t.next_date) >= 2).length;
  if (later > 0) lines.push(`Y ${later} más en los próximos días`);
  return { title: now.length > 0 ? 'Tus tareas de hoy' : 'Se viene una tarea', body: lines.join('\n') };
};

let lastReminderDay = null;
const sendDailyReminders = async () => {
  const today = todayInChile();
  const hour = hourInChile();
  if (lastReminderDay === today || hour < REMINDER_FROM || hour >= REMINDER_UNTIL) return;
  try {
    // Solo quien logra anotar el día envía: así no se repite aunque el servidor se reinicie
    const [claim] = await pool.query('INSERT IGNORE INTO reminder_days (day) VALUES (?)', [today]);
    lastReminderDay = today;
    if (claim.affectedRows === 0) return;

    const [people] = await pool.query(`
      SELECT DISTINCT m.family_id, m.member_key
      FROM push_subscriptions p
      JOIN member_accounts m ON m.user_id = p.user_id
    `);
    for (const familyId of new Set(people.map(p => p.family_id))) {
      try {
        const tasks = await listTasks(familyId, today);
        for (const { member_key } of people.filter(p => p.family_id === familyId)) {
          const reminder = buildReminder(tasks.filter(t => toMember(t.assigned_to) === member_key), today);
          // Vence a las 12 horas, para que no llegue "hoy" al día siguiente
          if (reminder) await notifyMembers(familyId, [member_key], reminder, 12);
        }
      } catch (error) {
        console.error('Family reminder error:', error.message);
      }
    }
  } catch (error) {
    console.error('Reminder error:', error.message);
  }
};

// GET tareas escritas por la familia
app.get('/api/task-names', auth, parentsOnly, async (req, res) => {
  try {
    const [rows] = await pool.query(
      'SELECT id, name FROM family_task_names WHERE family_id = ? ORDER BY name LIMIT 500',
      [req.user.familyId]
    );
    res.json(rows);
  } catch (error) {
    console.error('Get task names error:', error);
    res.status(500).json({ error: 'No se pudo cargar la lista' });
  }
});

// DELETE sacar una tarea escrita por la familia. Las tareas ya creadas no cambian.
app.delete('/api/task-names/:id', auth, parentsOnly, inTransaction('Delete task name', async (req, conn) => {
  await conn.query(
    'DELETE FROM family_task_names WHERE id = ? AND family_id = ?',
    [req.params.id, req.user.familyId]
  );
  return { success: true };
}));

// POST crear tarea
app.post('/api/tasks', auth, parentsOnly, async (req, res) => {
  let conn;
  try {
    const { familyId } = req.user;
    const { title, difficulty, estimated_time, description } = req.body;
    const recurrence = req.body.recurrence || 'once';
    const dueDate = recurrence === 'once' ? (req.body.dueDate || null) : null;
    const customDays = recurrence === 'weekly' && Array.isArray(req.body.customDays)
      ? [...new Set(req.body.customDays)].sort()
      : [];
    const assigned_to = toMember(req.body.assigned_to);
    const dayPart = req.body.dayPart || null;
    
    const members = await listMembers(familyId);
    if (!title || !members.some(m => m.member_key === assigned_to)) {
      return res.status(400).json({ error: 'Título y usuario asignado requeridos' });
    }
    if (!['once', 'daily', 'weekly'].includes(recurrence)) {
      return res.status(400).json({ error: 'Repetición inválida' });
    }
    if (recurrence === 'weekly' &&
        (customDays.length === 0 || customDays.some(d => !Number.isInteger(d) || d < 0 || d > 6))) {
      return res.status(400).json({ error: 'Elige al menos un día de la semana' });
    }
    if (dayPart && !DAY_PARTS.includes(dayPart)) {
      return res.status(400).json({ error: 'Momento del día inválido' });
    }
    if (dueDate && !isValidDate(dueDate)) {
      return res.status(400).json({ error: 'Fecha inválida' });
    }
    if (dueDate && dueDate < todayInChile()) {
      return res.status(400).json({ error: 'La fecha no puede ser anterior a hoy' });
    }
    
    conn = await pool.getConnection();
    await conn.beginTransaction();
    const [result] = await conn.query(`
      INSERT INTO tasks (family_id, title, assigned_to, recurrence, custom_days, difficulty, estimated_time, description)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      familyId, 
      title, 
      assigned_to, 
      recurrence, 
      JSON.stringify(customDays), 
      difficulty || 'fácil', 
      estimated_time || 10, 
      description || ''
    ]);
    
    if (dueDate) {
      await conn.query(
        'INSERT INTO task_due_dates (task_id, due_date) VALUES (?, ?)',
        [result.insertId, dueDate]
      );
    }
    if (dayPart) {
      await conn.query(
        'INSERT INTO task_day_parts (task_id, day_part) VALUES (?, ?)',
        [result.insertId, dayPart]
      );
    }
    await conn.commit();

    // saveName: la app avisa que el nombre no está en su lista. Si falla, la tarea igual queda creada.
    const ownName = cleanName(title);
    if (req.body.saveName === true && ownName && ownName.length <= 80) {
      await conn.query('INSERT IGNORE INTO family_task_names (family_id, name) VALUES (?, ?)', [familyId, ownName])
        .catch(error => console.error('Save task name error:', error.message));
    }

    // La tarea ya quedó guardada: si falla el aviso, no se pierde.
    // Quien se asigna una tarea a sí mismo no necesita aviso.
    let subscriptions = [];
    if (assigned_to !== req.member) {
      try {
        [subscriptions] = await conn.query(`
          SELECT p.endpoint, p.p256dh, p.auth
          FROM push_subscriptions p
          JOIN member_accounts m ON m.user_id = p.user_id
          WHERE m.family_id = ? AND m.member_key = ?
        `, [familyId, assigned_to]);
      } catch (error) {
        console.error('Push lookup error:', error.message);
      }
    }

    res.json({
      success: true,
      taskId: result.insertId,
      message: 'Tarea creada',
      hasAlerts: subscriptions.length > 0
    });

    sendPush(subscriptions, {
      title: 'Tienes una tarea nueva',
      body: `${title}, ${describeWhen(recurrence, customDays, dueDate)}`
    });
  } catch (error) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('Create task error:', error);
    res.status(400).json({ error: error.message });
  } finally {
    if (conn) conn.release();
  }
});

// PUT cambiar estado de tarea
app.put('/api/tasks/:taskId/state', auth, async (req, res) => {
  try {
    const { taskId } = req.params;
    const { status } = req.body;
    const today = todayInChile();
    
    if (!['pending', 'in_progress', 'completed'].includes(status)) {
      return res.status(400).json({ error: 'Estado inválido' });
    }
    
    const conn = await pool.getConnection();
    try {
      // Verificar que la tarea pertenece a la familia y está asignada a esta persona
      const [taskCheck] = await conn.query(
        'SELECT family_id, assigned_to, recurrence, custom_days FROM tasks WHERE id = ?',
        [taskId]
      );
      
      if (taskCheck.length === 0 || taskCheck[0].family_id !== req.user.familyId) {
        return res.status(403).json({ error: 'No tienes permiso' });
      }
      
      if (toMember(taskCheck[0].assigned_to) !== req.member) {
        return res.status(403).json({ error: 'Solo la persona asignada puede cambiar esta tarea' });
      }
      
      if (!isScheduledOn(taskCheck[0], today)) {
        return res.status(400).json({ error: 'Esta tarea no toca hoy' });
      }
      
      // Insertar o actualizar estado
      await conn.query(`
        INSERT INTO task_states (task_id, date, status, started_at, completed_at)
        VALUES (?, ?, ?, 
                IF(? = 'in_progress', NOW(), NULL),
                IF(? = 'completed', NOW(), NULL))
        ON DUPLICATE KEY UPDATE 
          status = ?,
          started_at = IF(? = 'in_progress', NOW(), started_at),
          completed_at = IF(? = 'completed', NOW(), completed_at)
      `, [taskId, today, status, status, status, status, status, status]);
      
      res.json({ success: true, message: 'Estado actualizado' });
    } finally {
      conn.release();
    }
  } catch (error) {
    console.error('Update task state error:', error);
    res.status(400).json({ error: error.message });
  }
});

// DELETE eliminar tarea
app.delete('/api/tasks/:taskId', auth, parentsOnly, inTransaction('Delete task', async (req, conn) => {
  const { taskId } = req.params;
  const { familyId } = req.user;
  await lockFamily(conn, familyId);
  const [[task]] = await conn.query(
    'SELECT assigned_to, difficulty, recurrence FROM tasks WHERE id = ? AND family_id = ?',
    [taskId, familyId]
  );
  if (!task) throw userError('No tienes permiso', 403);

  // Dejar de repetir una tarea no quita los puntos que ya se ganaron con ella
  if (isRecurring(task)) {
    const [[done]] = await conn.query(
      "SELECT COUNT(DISTINCT date) AS total FROM task_states WHERE task_id = ? AND status = 'completed'",
      [taskId]
    );
    const earned = Number(done.total) * pointsFor(task.difficulty);
    if (earned > 0) {
      await conn.query(`
        INSERT INTO saved_points (family_id, member_key, points) VALUES (?, ?, ?)
        ON DUPLICATE KEY UPDATE points = points + VALUES(points)
      `, [familyId, toMember(task.assigned_to), earned]);
    }
  }
  await conn.query('DELETE FROM task_states WHERE task_id = ?', [taskId]);
  await conn.query('DELETE FROM task_due_dates WHERE task_id = ?', [taskId]);
  await conn.query('DELETE FROM task_day_parts WHERE task_id = ?', [taskId]);
  await conn.query('DELETE FROM tasks WHERE id = ?', [taskId]);
  return { success: true, message: 'Tarea eliminada' };
}));

// ============ EVENTOS ============

app.get('/api/events', auth, async (req, res) => {
  try {
    const { familyId } = req.user;
    
    const conn = await pool.getConnection();
    try {
      const [events] = await conn.query(`
        SELECT * FROM events 
        WHERE family_id = ? AND event_date >= ?
        ORDER BY event_date
      `, [familyId, todayInChile()]);
      
      res.json(events);
    } finally {
      conn.release();
    }
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/events', auth, async (req, res) => {
  try {
    const { familyId } = req.user;
    const { title, eventDate, eventTime } = req.body;
    
    if (!title || !eventDate) {
      return res.status(400).json({ error: 'Título y fecha requeridos' });
    }
    
    const conn = await pool.getConnection();
    try {
      await conn.query(`
        INSERT INTO events (family_id, title, event_date, event_time, created_by)
        VALUES (?, ?, ?, ?, ?)
      `, [familyId, title, eventDate, eventTime || null, req.user.userId]);
      
      res.json({ success: true, message: 'Evento creado' });
    } finally {
      conn.release();
    }
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// DELETE eliminar evento
app.delete('/api/events/:id', auth, parentsOnly, async (req, res) => {
  try {
    const [result] = await pool.query(
      'DELETE FROM events WHERE id = ? AND family_id = ?',
      [req.params.id, req.user.familyId]
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'No se encontró. Recarga la página.' });
    }
    res.json({ success: true, message: 'Evento eliminado' });
  } catch (error) {
    console.error('Delete events error:', error);
    res.status(400).json({ error: error.message });
  }
});

// ============ GASTOS ============

app.get('/api/expenses', auth, async (req, res) => {
  try {
    const { familyId } = req.user;
    
    const conn = await pool.getConnection();
    try {
      const [expenses] = await conn.query(`
        SELECT * FROM expenses 
        WHERE family_id = ?
        ORDER BY expense_date DESC
      `, [familyId]);
      
      res.json(expenses);
    } finally {
      conn.release();
    }
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/expenses', auth, async (req, res) => {
  try {
    const { familyId } = req.user;
    const { description, amount, category, paidBy } = req.body;
    
    if (!description || !amount || !category) {
      return res.status(400).json({ error: 'Faltan campos requeridos' });
    }
    
    const numAmount = parseFloat(amount);
    if (isNaN(numAmount) || numAmount <= 0) {
      return res.status(400).json({ error: 'Monto inválido' });
    }
    
    const conn = await pool.getConnection();
    try {
      const expenseDate = todayInChile();
      
      await conn.query(`
        INSERT INTO expenses (family_id, description, amount, category, paid_by, expense_date, created_by)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `, [familyId, description, numAmount, category, paidBy || null, expenseDate, req.user.userId]);
      
      res.json({ success: true, message: 'Gasto registrado' });
    } finally {
      conn.release();
    }
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// DELETE eliminar gasto
app.delete('/api/expenses/:id', auth, parentsOnly, async (req, res) => {
  try {
    const [result] = await pool.query(
      'DELETE FROM expenses WHERE id = ? AND family_id = ?',
      [req.params.id, req.user.familyId]
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'No se encontró. Recarga la página.' });
    }
    res.json({ success: true, message: 'Gasto eliminado' });
  } catch (error) {
    console.error('Delete expenses error:', error);
    res.status(400).json({ error: error.message });
  }
});

// ============ PUNTOS ============

// Puntos de cada integrante: los ganados con sus tareas, y los que le quedan para canjear.
// Un canje pedido ya descuenta sus puntos; si se rechaza, vuelven.
const pointsOf = async (familyId, db = pool) => {
  const [rows] = await db.query(`
    SELECT DISTINCT t.id, t.assigned_to, t.difficulty, ts.date
    FROM tasks t
    JOIN task_states ts ON ts.task_id = t.id AND ts.status = 'completed'
    WHERE t.family_id = ?
      AND (t.recurrence IN ('daily', 'weekly')
           OR ts.date = (SELECT MAX(x.date) FROM task_states x WHERE x.task_id = t.id))
  `, [familyId]);
  const [saved] = await db.query('SELECT member_key, points FROM saved_points WHERE family_id = ?', [familyId]);
  const [spent] = await db.query(`
    SELECT member_key, SUM(cost) AS points FROM reward_requests
    WHERE family_id = ? AND status IN ('pending', 'approved')
    GROUP BY member_key
  `, [familyId]);

  const totals = new Map((await listMembers(familyId, db)).map(m => [m.member_key, { earned: 0, spent: 0 }]));
  for (const row of rows) {
    const person = totals.get(toMember(row.assigned_to));
    if (person) person.earned += pointsFor(row.difficulty);
  }
  for (const row of saved) if (totals.has(row.member_key)) totals.get(row.member_key).earned += Number(row.points);
  for (const row of spent) if (totals.has(row.member_key)) totals.get(row.member_key).spent = Number(row.points);
  return totals;
};

app.get('/api/points', auth, async (req, res) => {
  try {
    const totals = await pointsOf(req.user.familyId);
    res.json(
      [...totals]
        .map(([member, { earned, spent }]) => ({
          user_role: member,
          total_points: earned,
          available: Math.max(0, earned - spent)
        }))
        .sort((a, b) => b.total_points - a.total_points)
    );
  } catch (error) {
    console.error('Get points error:', error);
    res.status(400).json({ error: error.message });
  }
});

// ============ PREMIOS ============

const childrenOnly = (req, res, next) => {
  if (req.isParent) return res.status(403).json({ error: 'Los canjes los piden los hijos' });
  next();
};

// GET premios y canjes (cada hijo ve solo los suyos)
app.get('/api/rewards', auth, async (req, res) => {
  try {
    const { familyId } = req.user;
    const [rewards] = await pool.query(
      'SELECT id, name, cost FROM rewards WHERE family_id = ? ORDER BY cost, name',
      [familyId]
    );
    const [requests] = await pool.query(`
      SELECT id, member_key AS member, reward_name AS name, cost, status
      FROM reward_requests
      WHERE family_id = ? AND (? OR member_key = ?)
      ORDER BY status = 'pending' DESC, id DESC
      LIMIT 50
    `, [familyId, req.isParent ? 1 : 0, req.member]);
    res.json({ rewards, requests });
  } catch (error) {
    console.error('Get rewards error:', error);
    res.status(500).json({ error: 'No se pudieron cargar los premios' });
  }
});

app.post('/api/rewards', auth, parentsOnly, inTransaction('Add reward', async (req, conn) => {
  const { familyId } = req.user;
  const name = cleanName(req.body.name);
  const cost = Number(req.body.cost);
  if (!name || name.length > 40) throw userError('Escribe un premio de hasta 40 letras');
  if (!Number.isInteger(cost) || cost < 1 || cost > 100000) {
    throw userError('La puntuación debe ser un número entero, desde 1');
  }
  await lockFamily(conn, familyId);
  const [existing] = await conn.query('SELECT name FROM rewards WHERE family_id = ?', [familyId]);
  if (existing.length >= 50) throw userError('Ya tienen 50 premios. Quita alguno antes de agregar otro.');
  if (existing.some(r => sameName(r.name, name))) throw userError(`Ya existe el premio ${name}`);
  const [created] = await conn.query(
    'INSERT INTO rewards (family_id, name, cost) VALUES (?, ?, ?)',
    [familyId, name, cost]
  );
  return { success: true, id: created.insertId };
}));

// DELETE quitar un premio. Los canjes ya pedidos se conservan.
app.delete('/api/rewards/:id', auth, parentsOnly, inTransaction('Delete reward', async (req, conn) => {
  await conn.query('DELETE FROM rewards WHERE id = ? AND family_id = ?', [req.params.id, req.user.familyId]);
  return { success: true };
}));

// POST pedir un canje
app.post('/api/rewards/:id/request', auth, childrenOnly, inTransaction('Request reward', async (req, conn) => {
  const { familyId } = req.user;
  // Con la familia bloqueada, dos toques seguidos no gastan los mismos puntos
  await lockFamily(conn, familyId);
  const [[reward]] = await conn.query(
    'SELECT name, cost FROM rewards WHERE id = ? AND family_id = ?',
    [req.params.id, familyId]
  );
  if (!reward) throw userError('Ese premio ya no está disponible', 404);
  const { earned, spent } = (await pointsOf(familyId, conn)).get(req.member);
  if (earned - spent < reward.cost) throw userError('Todavía no te alcanzan los puntos');
  await conn.query(
    'INSERT INTO reward_requests (family_id, member_key, reward_name, cost) VALUES (?, ?, ?, ?)',
    [familyId, req.member, reward.name, reward.cost]
  );

  const parents = (await listMembers(familyId, conn)).filter(m => m.is_parent).map(m => m.member_key);
  notifyMembers(familyId, parents, {
    title: `${req.memberName} quiere canjear un premio`,
    body: `${reward.name}, ${reward.cost} puntos. Entra a Premios para aprobarlo.`
  });
  return { success: true };
}));

// PUT aprobar o rechazar un canje
app.put('/api/reward-requests/:id', auth, parentsOnly, inTransaction('Resolve reward', async (req, conn) => {
  const { familyId } = req.user;
  if (typeof req.body.approve !== 'boolean') throw userError('Indica si apruebas o rechazas el canje');
  const status = req.body.approve ? 'approved' : 'rejected';
  const [changed] = await conn.query(
    "UPDATE reward_requests SET status = ? WHERE id = ? AND family_id = ? AND status = 'pending'",
    [status, req.params.id, familyId]
  );
  if (changed.affectedRows !== 1) throw userError('Este canje ya se resolvió. Recarga la página.');
  const [[request]] = await conn.query(
    'SELECT member_key, reward_name, cost FROM reward_requests WHERE id = ?',
    [req.params.id]
  );
  notifyMembers(familyId, [request.member_key], req.body.approve
    ? { title: '¡Premio aprobado!', body: `Ganaste: ${request.reward_name}` }
    : { title: 'Canje no aprobado', body: `${request.reward_name}. Recuperaste tus ${request.cost} puntos.` });
  return { success: true };
}));

// ============ SERVIDOR ============

const PORT = process.env.PORT || 3000;
initDatabase()
  .then(() => {
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`🚀 FamilyHub API corriendo en puerto ${PORT}`);
      sendDailyReminders();
      setInterval(sendDailyReminders, 5 * 60 * 1000);
    });
  })
  .catch((error) => {
    console.error('❌ No se pudo preparar la base de datos:', error);
    process.exit(1);
  });
