import 'dotenv/config';
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import bcrypt from 'bcryptjs';
import express from 'express';
import helmet from 'helmet';
import multer from 'multer';
import mysql from 'mysql2/promise';
import { Server as SocketServer } from 'socket.io';

const API_PORT = Number(process.env.API_PORT ?? 3000);
const API_HOST = process.env.API_HOST ?? '127.0.0.1';
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const USER_FEATURES = new Set(['orders', 'menu', 'kitchen']);
const SHIFT_TIMEZONE = process.env.SHIFT_TIMEZONE ?? 'Asia/Karachi';
const shiftDateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: SHIFT_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

if (!process.env.DB_USER || !process.env.DB_PASSWORD || !process.env.DB_NAME) {
  throw new Error('Set DB_USER, DB_PASSWORD, and DB_NAME in the root .env file.');
}

if (process.env.DB_NAME !== 'hawt_pos') {
  throw new Error('DB_NAME must be hawt_pos for this database setup.');
}

const pool = mysql.createPool({
  host: process.env.DB_HOST ?? '127.0.0.1',
  port: Number(process.env.DB_PORT ?? 3306),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  timezone: 'Z',
  dateStrings: true,
  supportBigNumbers: true,
});

const app = express();
const server = http.createServer(app);
const io = new SocketServer(server, { serveClient: false });
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD_BYTES } });
let shiftSweepTimer;

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const route = (handler) => (req, res, next) =>
  Promise.resolve(handler(req, res, next)).catch(next);

const rows = async (sql, values = [], connection = pool) => {
  const [result] = await connection.execute(sql, values);
  return result;
};

async function transaction(callback) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const result = await callback(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

function dateIso(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  const source = String(value);
  const normalized = source.includes('T') ? source : source.replace(' ', 'T');
  return new Date(/[zZ]|[+-]\d{2}:\d{2}$/.test(normalized) ? normalized : `${normalized}Z`).toISOString();
}

function number(value) {
  return Number(value ?? 0);
}

function zonedDateParts(date) {
  return Object.fromEntries(
    shiftDateFormatter.formatToParts(date)
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, Number(part.value)]),
  );
}

function dateString({ year, month, day }) {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function shiftBusinessDate(date = new Date()) {
  const parts = zonedDateParts(date);
  const businessDay = new Date(Date.UTC(parts.year, parts.month - 1, parts.day - (parts.hour < 5 ? 1 : 0)));
  return dateString({
    year: businessDay.getUTCFullYear(),
    month: businessDay.getUTCMonth() + 1,
    day: businessDay.getUTCDate(),
  });
}

function shiftDateByDays(date, days) {
  const [year, month, day] = date.split('-').map(Number);
  const shifted = new Date(Date.UTC(year, month - 1, day + days));
  return dateString({
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  });
}

function shiftBusinessStart(date) {
  const [year, month, day] = date.split('-').map(Number);
  const target = Date.UTC(year, month - 1, day, 5);
  let timestamp = target;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const parts = zonedDateParts(new Date(timestamp));
    const represented = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
    timestamp += target - represented;
  }
  return new Date(timestamp);
}

function discountAmount(subtotal, type, value) {
  const requested = Math.max(0, number(value));
  const amount = type === 'percentage' ? subtotal * Math.min(requested, 100) / 100 : requested;
  return Math.min(subtotal, Math.round(amount * 100) / 100);
}

function publicUser(row) {
  return {
    id: number(row.id),
    name: row.name,
    username: row.username,
    role: row.role,
    is_active: Boolean(row.is_active),
    inventory_notifications: Boolean(row.inventory_notifications),
    features: row.features ?? [],
  };
}

function publicVendor(row) {
  return {
    id: number(row.id),
    vendor_name: row.vendor_name,
    contact_name: row.contact_name,
    phone: row.phone,
    email: row.email,
    address: row.address,
    assigned_item_count: number(row.assigned_item_count ?? 0),
  };
}

function vendorPayload(body) {
  const email = optionalText(body?.email, 'Email', 254);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, 'Enter a valid vendor email address.');
  }
  return {
    vendor_name: requiredText(body?.vendor_name, 'Vendor name', 120),
    contact_name: optionalText(body?.contact_name, 'Contact name', 120),
    phone: optionalText(body?.phone, 'Phone', 40),
    email,
    address: optionalText(body?.address, 'Address', 500),
  };
}

function parseId(value, label = 'id') {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(400, `Invalid ${label}.`);
  return id;
}

function optionalId(value, label = 'id') {
  if (value === undefined || value === null || value === '') return null;
  return parseId(value, label);
}

function requiredText(value, label, maxLength) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
    throw new HttpError(400, `${label} is required and must be at most ${maxLength} characters.`);
  }
  return value.trim();
}

function optionalText(value, label, maxLength) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.trim().length > maxLength) {
    throw new HttpError(400, `${label} must be at most ${maxLength} characters.`);
  }
  return value.trim() || null;
}

function booleanValue(value, label) {
  if (value === true || value === 1 || value === 'true' || value === '1') return true;
  if (value === false || value === 0 || value === 'false' || value === '0') return false;
  throw new HttpError(400, `${label} must be true or false.`);
}

function setSessionCookie(res, token) {
  res.cookie('pos_session', token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_MS,
  });
}

function clearSessionCookie(res) {
  res.clearCookie('pos_session', { httpOnly: true, sameSite: 'lax', path: '/' });
}

function cookieValue(req, name) {
  const prefix = `${name}=`;
  const pair = (req.headers.cookie ?? '').split(';').map((part) => part.trim()).find((part) => part.startsWith(prefix));
  return pair ? pair.slice(prefix.length) : null;
}

async function sessionForToken(token) {
  if (!token) return null;
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const result = await rows(
    `SELECT u.id, u.name, u.username, u.role, u.is_active, u.inventory_notifications
       FROM user_sessions s
       JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.revoked_at IS NULL
        AND s.expires_at > UTC_TIMESTAMP() AND u.is_active = 1
      LIMIT 1`,
    [tokenHash],
  );
  return result[0]
    ? publicUser({ ...result[0], features: await userFeatures(result[0].id) })
    : null;
}

const requireAuth = route(async (req, _res, next) => {
  const token = cookieValue(req, 'pos_session');
  const user = await sessionForToken(token);
  if (!user) throw new HttpError(401, 'Please sign in.');
  req.user = user;
  next();
});

function requireAdmin(req, _res, next) {
  if (req.user?.role !== 'admin') return next(new HttpError(403, 'Only admins can do this.'));
  next();
}

function requireFeature(feature) {
  return (req, _res, next) => {
    if (req.user?.role === 'admin' || req.user?.features?.includes(feature)) return next();
    next(new HttpError(403, `You do not have access to ${feature}.`));
  };
}

async function closeExpiredShifts() {
  await rows(
    `UPDATE mst_shifts SET ended_at = UTC_TIMESTAMP(), ended_by = NULL, end_reason = 'auto'
      WHERE ended_at IS NULL AND business_date < ?`,
    [shiftBusinessDate()],
  );
}

async function lockActiveShift(userId, shiftId, connection) {
  const [shift] = await rows(
    'SELECT id FROM mst_shifts WHERE id = ? AND user_id = ? AND ended_at IS NULL FOR UPDATE',
    [shiftId, userId],
    connection,
  );
  if (!shift) {
    throw new HttpError(409, 'Your shift has ended. Start a new shift to take orders.', 'SHIFT_NOT_STARTED');
  }
}

const requireActiveShift = route(async (req, _res, next) => {
  await closeExpiredShifts();
  const [shift] = await rows(
    `SELECT id, business_date, started_at FROM mst_shifts
      WHERE user_id = ? AND ended_at IS NULL
      ORDER BY started_at DESC LIMIT 1`,
    [req.user.id],
  );
  if (!shift) {
    throw new HttpError(409, 'Start your shift before taking orders.', 'SHIFT_NOT_STARTED');
  }
  req.shift = {
    id: number(shift.id),
    business_date: String(shift.business_date).slice(0, 10),
    started_at: dateIso(shift.started_at),
  };
  next();
});

function parseUserFeatures(value, label = 'features') {
  if (!Array.isArray(value) || value.some((feature) => typeof feature !== 'string' || !USER_FEATURES.has(feature))) {
    throw new HttpError(400, `${label} must contain only orders, menu, or kitchen.`);
  }
  return [...new Set(value)];
}

async function userFeatures(userId, connection = pool) {
  const result = await rows(
    'SELECT feature_key FROM user_features WHERE user_id = ? ORDER BY feature_key',
    [userId],
    connection,
  );
  return result.map((row) => row.feature_key);
}

async function userWithFeatures(userId, connection = pool) {
  const [user] = await rows(
    'SELECT id, name, username, role, is_active, inventory_notifications FROM users WHERE id = ?',
    [userId],
    connection,
  );
  if (!user) return null;
  return publicUser({ ...user, features: await userFeatures(userId, connection) });
}

async function inventorySummary(connection = pool) {
  const stockRows = await rows(
    `SELECT i.id, i.item_name, u.symbol AS unit, i.unit_code, u.dimension AS unit_dimension,
            i.default_vendor_id, v.vendor_name AS default_vendor_name,
            i.unit_cost, i.minimum_quantity,
            (COALESCE(p.base_quantity, 0) - COALESCE(c.quantity, 0)) / u.conversion_to_base AS quantity,
            COALESCE(p.average_base_unit_cost, 0) * u.conversion_to_base AS average_unit_cost,
            (COALESCE(p.base_quantity, 0) - COALESCE(c.quantity, 0))
              * COALESCE(p.average_base_unit_cost, 0) AS stock_value
       FROM inventory_items i
       JOIN inventory_units u ON u.unit_code = i.unit_code
       LEFT JOIN vendors v ON v.id = i.default_vendor_id
       LEFT JOIN (
         SELECT inventory_item_id, SUM(base_quantity) AS base_quantity,
                SUM(base_quantity * base_unit_cost) / NULLIF(SUM(base_quantity), 0) AS average_base_unit_cost
           FROM inventory_purchases
          GROUP BY inventory_item_id
       ) p ON p.inventory_item_id = i.id
       LEFT JOIN (
         SELECT inventory_item_id, SUM(quantity) AS quantity
           FROM inventory_consumptions
          GROUP BY inventory_item_id
       ) c ON c.inventory_item_id = i.id
      ORDER BY i.item_name, i.unit`,
    [],
    connection,
  );
  const recipeRows = await rows(
    `SELECT r.inventory_item_id, r.menu_item_id, m.name AS menu_item_name,
            r.quantity_per_sale / u.conversion_to_base AS quantity_per_sale
       FROM inventory_recipes r
       JOIN inventory_items i ON i.id = r.inventory_item_id
       JOIN inventory_units u ON u.unit_code = i.unit_code
       JOIN menu_items m ON m.id = r.menu_item_id
      ORDER BY m.name`,
    [],
    connection,
  );
  const recipesByItem = new Map();
  for (const recipe of recipeRows) {
    const recipes = recipesByItem.get(number(recipe.inventory_item_id)) ?? [];
    recipes.push({
      menu_item_id: number(recipe.menu_item_id),
      menu_item_name: recipe.menu_item_name,
      quantity_per_sale: number(recipe.quantity_per_sale),
    });
    recipesByItem.set(number(recipe.inventory_item_id), recipes);
  }
  const items = stockRows.map((row) => {
    const quantity = number(row.quantity);
    const averageUnitCost = number(row.average_unit_cost);
    return {
      id: number(row.id),
      item_name: row.item_name,
      unit: row.unit,
      unit_code: row.unit_code,
      unit_dimension: row.unit_dimension,
      default_vendor_id: row.default_vendor_id === null ? null : number(row.default_vendor_id),
      default_vendor_name: row.default_vendor_name ?? null,
      unit_cost: number(row.unit_cost),
      quantity,
      minimum_quantity: number(row.minimum_quantity),
      average_unit_cost: averageUnitCost,
      stock_value: number(row.stock_value),
      recipes: recipesByItem.get(number(row.id)) ?? [],
    };
  });
  return {
    items,
    total_items: items.length,
    low_stock_count: items.filter((item) => item.quantity <= item.minimum_quantity).length,
    recipe_count: items.reduce((total, item) => total + item.recipes.length, 0),
    total_value: items.reduce((total, item) => total + item.stock_value, 0),
  };
}

async function inventoryProductionPlan(connection = pool) {
  const rowsWithRecipes = await rows(
    `SELECT mi.id AS menu_item_id, r.inventory_item_id, r.quantity_per_sale,
            COALESCE(p.base_quantity, 0) - COALESCE(c.quantity, 0) AS stock_base_quantity
       FROM menu_items mi
       JOIN categories cat ON cat.id = mi.category_id AND cat.is_active = 1
       LEFT JOIN inventory_recipes r ON r.menu_item_id = mi.id
       LEFT JOIN (
         SELECT inventory_item_id, SUM(base_quantity) AS base_quantity
           FROM inventory_purchases GROUP BY inventory_item_id
       ) p ON p.inventory_item_id = r.inventory_item_id
       LEFT JOIN (
         SELECT inventory_item_id, SUM(quantity) AS quantity
           FROM inventory_consumptions GROUP BY inventory_item_id
       ) c ON c.inventory_item_id = r.inventory_item_id
      WHERE mi.is_active = 1`,
    [],
    connection,
  );
  const suggestions = new Map();
  for (const recipe of rowsWithRecipes) {
    const menuItemId = number(recipe.menu_item_id);
    if (!suggestions.has(menuItemId)) suggestions.set(menuItemId, null);
    if (recipe.inventory_item_id === null) continue;
    const available = number(recipe.stock_base_quantity);
    const perSale = number(recipe.quantity_per_sale);
    const possible = perSale > 0 ? Math.max(0, Math.floor(available / perSale)) : 0;
    const current = suggestions.get(menuItemId);
    suggestions.set(menuItemId, current === null ? possible : Math.min(current, possible));
  }
  const manualRows = await rows('SELECT menu_item_id, quantity FROM production_plan', [], connection);
  const manualById = new Map(manualRows.map((entry) => [number(entry.menu_item_id), number(entry.quantity)]));
  return [...suggestions].map(([menuItemId, suggested]) => {
    const isManual = manualById.has(menuItemId);
    const suggestedQuantity = suggested ?? 0;
    return {
      menu_item_id: menuItemId,
      quantity: isManual ? manualById.get(menuItemId) : suggestedQuantity,
      suggested_quantity: suggestedQuantity,
      is_manual: isManual,
    };
  });
}

async function lowStockNotification() {
  const summary = await inventorySummary();
  const lowStock = summary.items
    .filter((item) => item.quantity <= item.minimum_quantity)
    .map(({ item_name, unit, quantity, minimum_quantity }) => ({
      item_name,
      unit,
      quantity,
      minimum_quantity,
    }));
  return lowStock.length ? { items: lowStock, created_at: new Date().toISOString() } : null;
}

async function emitInventoryLowStock() {
  try {
    const notification = await lowStockNotification();
    if (!notification) return;
    const recipients = await rows(
      `SELECT id FROM users
        WHERE is_active = 1 AND (role = 'admin' OR inventory_notifications = 1)`,
    );
    for (const recipient of recipients) {
      io.to(`user:${number(recipient.id)}`).emit('inventory:low-stock', notification);
    }
  } catch (error) {
    console.error('Could not send inventory low-stock notifications:', error.message);
  }
}

async function recordInventoryConsumption(orderItem, connection) {
  const recipes = await rows(
    `SELECT inventory_item_id, quantity_per_sale
       FROM inventory_recipes WHERE menu_item_id = ?`,
    [orderItem.menu_item_id],
    connection,
  );
  const quantities = new Map();
  for (const recipe of recipes) {
    quantities.set(
      number(recipe.inventory_item_id),
      (quantities.get(number(recipe.inventory_item_id)) ?? 0) +
        number(recipe.quantity_per_sale) * number(orderItem.quantity),
    );
  }
  if (orderItem.is_meal) {
    const [meal] = await rows(
      `SELECT drink_inventory_item_id, drink_quantity, fries_menu_item_id
         FROM menu_item_meals WHERE menu_item_id = ?`,
      [orderItem.menu_item_id],
      connection,
    );
    if (meal) {
      const drinkId = number(meal.drink_inventory_item_id);
      quantities.set(
        drinkId,
        (quantities.get(drinkId) ?? 0) + number(meal.drink_quantity) * number(orderItem.quantity),
      );
      const friesRecipes = await rows(
        `SELECT inventory_item_id, quantity_per_sale
           FROM inventory_recipes WHERE menu_item_id = ?`,
        [meal.fries_menu_item_id],
        connection,
      );
      for (const recipe of friesRecipes) {
        const ingredientId = number(recipe.inventory_item_id);
        quantities.set(
          ingredientId,
          (quantities.get(ingredientId) ?? 0) +
            number(recipe.quantity_per_sale) * number(orderItem.quantity),
        );
      }
    }
  }
  for (const [inventoryItemId, quantity] of quantities) {
    await rows(
      `INSERT INTO inventory_consumptions (inventory_item_id, order_item_id, quantity, served_at)
       VALUES (?, ?, ?, UTC_TIMESTAMP())`,
      [inventoryItemId, orderItem.id, quantity],
      connection,
    );
  }
}

function parseJsonArray(value, label) {
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new HttpError(400, `${label} must be a valid JSON array.`);
    }
  }
  if (!Array.isArray(parsed)) throw new HttpError(400, `${label} must be an array.`);
  return parsed;
}

async function normalizeMenuIngredients(value, connection = pool) {
  if (value === undefined) return null;
  const entries = parseJsonArray(value, 'ingredients').map((entry) => ({
    inventory_item_id: parseId(entry?.inventory_item_id, 'inventory item id'),
    quantity_per_sale: Number(entry?.quantity_per_sale),
  }));
  if (
    entries.some((entry) => !Number.isFinite(entry.quantity_per_sale) || entry.quantity_per_sale <= 0) ||
    entries.length !== new Set(entries.map((entry) => entry.inventory_item_id)).size
  ) {
    throw new HttpError(400, 'Ingredient quantities must be positive, with no duplicate ingredients.');
  }
  if (!entries.length) return [];
  const ingredients = await rows(
    `SELECT i.id, u.conversion_to_base
       FROM inventory_items i
       JOIN inventory_units u ON u.unit_code = i.unit_code
      WHERE i.id IN (${entries.map(() => '?').join(',')})`,
    entries.map((entry) => entry.inventory_item_id),
    connection,
  );
  if (ingredients.length !== entries.length) {
    throw new HttpError(400, 'A recipe references an unknown inventory item.');
  }
  const conversionById = new Map(ingredients.map((item) => [number(item.id), number(item.conversion_to_base)]));
  return entries.map((entry) => ({
    inventory_item_id: entry.inventory_item_id,
    quantity_per_sale: entry.quantity_per_sale * conversionById.get(entry.inventory_item_id),
  }));
}

async function normalizeMealConfig(body, menuItemId, connection = pool) {
  const drinkId = parseId(body?.meal_drink_inventory_item_id, 'meal drink inventory item id');
  const friesId = parseId(body?.meal_fries_menu_item_id, 'meal fries menu item id');
  const drinkQuantity = Number(body?.meal_drink_quantity);
  if (!Number.isFinite(drinkQuantity) || drinkQuantity <= 0) {
    throw new HttpError(400, 'Drink quantity per meal must be greater than zero.');
  }
  if (menuItemId === friesId) throw new HttpError(400, 'A menu item cannot be its own meal fries option.');
  const [drink] = await rows(
    `SELECT u.conversion_to_base FROM inventory_items i
       JOIN inventory_units u ON u.unit_code = i.unit_code
      WHERE i.id = ?`,
    [drinkId],
    connection,
  );
  if (!drink) throw new HttpError(400, 'Choose an existing drink ingredient from inventory.');
  const [fries] = await rows(
    'SELECT id FROM menu_items WHERE id = ? AND is_active = 1',
    [friesId],
    connection,
  );
  if (!fries) throw new HttpError(400, 'Choose an active menu item for the meal fries option.');
  return {
    drink_inventory_item_id: drinkId,
    drink_quantity: drinkQuantity * number(drink.conversion_to_base),
    fries_menu_item_id: friesId,
  };
}

async function saveMenuConfiguration(menuItemId, ingredients, mealConfig, connection) {
  if (ingredients !== null) {
    await rows('DELETE FROM inventory_recipes WHERE menu_item_id = ?', [menuItemId], connection);
    for (const ingredient of ingredients) {
      await rows(
        `INSERT INTO inventory_recipes (inventory_item_id, menu_item_id, quantity_per_sale)
         VALUES (?, ?, ?)`,
        [ingredient.inventory_item_id, menuItemId, ingredient.quantity_per_sale],
        connection,
      );
    }
  }
  if (mealConfig !== undefined) {
    await rows('DELETE FROM menu_item_meals WHERE menu_item_id = ?', [menuItemId], connection);
    if (mealConfig) {
      await rows(
        `INSERT INTO menu_item_meals
           (menu_item_id, drink_inventory_item_id, drink_quantity, fries_menu_item_id)
         VALUES (?, ?, ?, ?)`,
        [
          menuItemId,
          mealConfig.drink_inventory_item_id,
          mealConfig.drink_quantity,
          mealConfig.fries_menu_item_id,
        ],
        connection,
      );
    }
  }
}

async function menuItemResponse(id, connection = pool) {
  const [item] = await rows(
    `SELECT mi.id, mi.category_id, mi.name, mi.description, mi.price, mi.meal_available, mi.meal_price,
            mi.prep_time_minutes, mi.image_document_id, mi.is_available
       FROM menu_items mi WHERE mi.id = ?`,
    [id],
    connection,
  );
  if (!item) throw new HttpError(404, 'Menu item not found.');
  const ingredients = await rows(
    `SELECT r.inventory_item_id, i.item_name, i.unit,
            r.quantity_per_sale / u.conversion_to_base AS quantity_per_sale
       FROM inventory_recipes r
       JOIN inventory_items i ON i.id = r.inventory_item_id
       JOIN inventory_units u ON u.unit_code = i.unit_code
      WHERE r.menu_item_id = ? ORDER BY i.item_name`,
    [id],
    connection,
  );
  const [meal] = await rows(
    `SELECT meal.drink_inventory_item_id,
            meal.drink_quantity / drink_unit.conversion_to_base AS drink_quantity,
            drink.unit AS drink_unit, meal.fries_menu_item_id, fries.name AS fries_menu_item_name
       FROM menu_item_meals meal
       JOIN inventory_items drink ON drink.id = meal.drink_inventory_item_id
       JOIN inventory_units drink_unit ON drink_unit.unit_code = drink.unit_code
       JOIN menu_items fries ON fries.id = meal.fries_menu_item_id
      WHERE meal.menu_item_id = ?`,
    [id],
    connection,
  );
  return {
    id: number(item.id),
    category_id: number(item.category_id),
    name: item.name,
    description: item.description ?? undefined,
    image_url: item.image_document_id ? `/api/documents/${number(item.image_document_id)}` : undefined,
    price: number(item.price),
    meal_available: Boolean(item.meal_available),
    meal_price: number(item.meal_price),
    ingredients: ingredients.map((ingredient) => ({
      inventory_item_id: number(ingredient.inventory_item_id),
      item_name: ingredient.item_name,
      unit: ingredient.unit,
      quantity_per_sale: number(ingredient.quantity_per_sale),
    })),
    meal_drink_inventory_item_id: meal ? number(meal.drink_inventory_item_id) : null,
    meal_drink_quantity: meal ? number(meal.drink_quantity) : null,
    meal_drink_unit: meal?.drink_unit ?? null,
    meal_fries_menu_item_id: meal ? number(meal.fries_menu_item_id) : null,
    meal_fries_menu_item_name: meal?.fries_menu_item_name ?? null,
    prep_time_minutes: number(item.prep_time_minutes),
    is_available: Boolean(item.is_available),
  };
}

function isOpenStatus(status) {
  return status === 'draft' || status === 'in_progress';
}

function hasActiveLock(order) {
  return order.lock_expires_at && new Date(dateIso(order.lock_expires_at)).getTime() > Date.now();
}

function assertOrderAccess(order, user) {
  if (user.role !== 'admin' && number(order.created_by) !== user.id) {
    throw new HttpError(403, 'This order belongs to another user.');
  }
}

function assertOrderLock(order, user) {
  if (number(order.locked_by) !== user.id || !hasActiveLock(order)) {
    throw new HttpError(409, 'Your hold on this order expired. Open it again.');
  }
}

async function logActivity(orderId, userId, action, details = null, connection = pool) {
  await rows(
    `INSERT INTO activity_log (order_id, user_id, action, details, ip_address)
     VALUES (?, ?, ?, ?, ?)`,
    [orderId, userId, action, details ? JSON.stringify(details) : null, null],
    connection,
  );
}

async function emitOrderEvent(event) {
  io.emit(event);
}

function mapOrder(row, rounds) {
  return {
    id: number(row.id),
    order_no: row.order_no,
    order_type: row.order_type,
    status: row.status,
    customer_name: row.customer_name,
    customer_phone: row.customer_phone,
    delivery_address: row.delivery_address,
    table_no: row.table_no,
    notes: row.notes,
    created_by: number(row.created_by),
    created_by_name: row.created_by_name,
    locked_by: row.locked_by === null ? null : number(row.locked_by),
    locked_by_name: row.locked_by_name ?? null,
    lock_expires_at: dateIso(row.lock_expires_at),
    rounds,
    subtotal: number(row.subtotal),
    discount: number(row.discount),
    discount_type: row.discount_type ?? 'amount',
    discount_value: number(row.discount_value ?? row.discount),
    tax: number(row.tax),
    delivery_fee: number(row.delivery_fee),
    total: number(row.total),
    created_at: dateIso(row.created_at),
    updated_at: dateIso(row.updated_at),
    checked_out_at: dateIso(row.checked_out_at),
    cancellation_reason: row.cancellation_reason ?? null,
  };
}

async function getOrder(id, connection = pool) {
  const result = await rows(
    `SELECT o.*, creator.name AS created_by_name, locker.name AS locked_by_name
       FROM orders o
       JOIN users creator ON creator.id = o.created_by
       LEFT JOIN users locker ON locker.id = o.locked_by
      WHERE o.id = ?`,
    [id],
    connection,
  );
  const order = result[0];
  if (!order) throw new HttpError(404, 'Order not found.');

  const roundRows = await rows(
    `SELECT id, round_no, status, estimated_minutes, estimated_ready_at, created_at
       FROM order_rounds WHERE order_id = ? ORDER BY round_no`,
    [id],
    connection,
  );
  const rounds = [];
  for (const round of roundRows) {
    const itemRows = await rows(
      `SELECT id, round_id, menu_item_id, item_name, unit_price, prep_time_minutes,
              quantity, line_total, is_meal, remarks, served_at
         FROM order_items
        WHERE round_id = ? AND voided_at IS NULL
        ORDER BY id`,
      [round.id],
      connection,
    );
    if (itemRows.length === 0) continue;
    rounds.push({
      id: number(round.id),
      round_no: number(round.round_no),
      status: round.status,
      estimated_minutes: number(round.estimated_minutes),
      estimated_ready_at: dateIso(round.estimated_ready_at),
      created_at: dateIso(round.created_at),
      items: itemRows.map((item) => ({
        id: number(item.id),
        round_id: number(item.round_id),
        menu_item_id: number(item.menu_item_id),
        item_name: item.item_name,
        unit_price: number(item.unit_price),
        prep_time_minutes: number(item.prep_time_minutes),
        quantity: number(item.quantity),
        line_total: number(item.line_total),
        is_meal: Boolean(item.is_meal),
        remarks: item.remarks ?? null,
        served_at: dateIso(item.served_at),
      })),
    });
  }
  return mapOrder(order, rounds);
}

async function readLockTimeout(connection = pool) {
  const result = await rows(
    "SELECT value FROM app_config WHERE config_key = 'setting.lock_timeout_minutes'",
    [],
    connection,
  );
  const configured = Number(result[0]?.value ?? 5);
  return Number.isInteger(configured) && configured > 0 ? configured : 5;
}

async function updateLock(orderId, userId, connection) {
  const minutes = await readLockTimeout(connection);
  await rows(
    `UPDATE orders
        SET locked_by = ?, locked_at = UTC_TIMESTAMP(),
            lock_expires_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL ${minutes} MINUTE)
      WHERE id = ?`,
    [userId, orderId],
    connection,
  );
}

async function userCapacity(role, connection) {
  const key = role === 'admin' ? 'limit.max_admin_users' : 'limit.max_staff_users';
  const result = await rows('SELECT value FROM app_config WHERE config_key = ? FOR UPDATE', [key], connection);
  if (!result[0]) throw new Error(`Required user limit setting ${key} is missing from app_config.`);
  const limit = Number(result[0].value);
  if (!Number.isInteger(limit) || limit < -1) throw new Error(`Invalid user limit setting ${key}.`);
  return limit;
}

async function assertUserCapacity(role, connection) {
  const maximum = await userCapacity(role, connection);
  if (maximum === -1) return;
  const result = await rows(
    'SELECT COUNT(*) AS total FROM users WHERE role = ? AND is_active = 1',
    [role],
    connection,
  );
  if (number(result[0].total) >= maximum) {
    throw new HttpError(409, `The allowed number of active ${role} users has been reached.`);
  }
}

async function assertNotLastAdmin(userId, nextRole, nextActive, connection) {
  const [current] = await rows('SELECT role, is_active FROM users WHERE id = ? FOR UPDATE', [userId], connection);
  if (!current || current.role !== 'admin' || !current.is_active || (nextRole === 'admin' && nextActive)) return;
  await rows(
    "SELECT config_key FROM app_config WHERE config_key = 'limit.max_admin_users' FOR UPDATE",
    [],
    connection,
  );
  const [result] = await rows(
    "SELECT COUNT(*) AS total FROM users WHERE role = 'admin' AND is_active = 1",
    [],
    connection,
  );
  if (number(result.total) <= 1) throw new HttpError(409, 'At least one active admin account must remain.');
}

function userCapacityResponse(adminCount, staffCount, adminMax, staffMax) {
  return {
    active_users: number(adminCount) + number(staffCount),
    max_users: adminMax === -1 || staffMax === -1 ? -1 : adminMax + staffMax,
    active_admins: number(adminCount),
    max_admins: adminMax,
    active_staff: number(staffCount),
    max_staff: staffMax,
  };
}

function getImageMime(buffer) {
  if (
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  ) return 'image/png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) return 'image/webp';
  if (buffer.length >= 6 && /^GIF8[79]a$/.test(buffer.toString('ascii', 0, 6))) return 'image/gif';
  return null;
}

async function saveImage(file, userId, menuItemId = null) {
  const mime = getImageMime(file.buffer);
  if (!mime) throw new HttpError(400, 'Choose a valid PNG, JPEG, GIF, or WebP image.');
  const uploadLimit = await rows(
    "SELECT value FROM app_config WHERE config_key = 'limit.max_upload_mb'",
  );
  const maxMb = Number(uploadLimit[0]?.value ?? 5);
  if (!Number.isFinite(maxMb) || file.size > maxMb * 1024 * 1024) {
    throw new HttpError(400, `Image must be ${maxMb} MB or smaller.`);
  }
  return transaction(async (connection) => {
    const sha256 = createHash('sha256').update(file.buffer).digest('hex');
    const result = await rows(
      `INSERT INTO documents
         (doc_type, entity_type, entity_id, original_name, mime_type, size_bytes, sha256, uploaded_by)
       VALUES ('item_photo', 'menu_item', ?, ?, ?, ?, ?, ?)`,
      [menuItemId, file.originalname.slice(0, 255), mime, file.size, sha256, userId],
      connection,
    );
    await rows(
      'INSERT INTO document_blobs (document_id, content) VALUES (?, ?)',
      [result.insertId, file.buffer],
      connection,
    );
    return number(result.insertId);
  });
}

app.disable('x-powered-by');
app.use(helmet({ crossOriginResourcePolicy: { policy: 'same-site' } }));
app.use(express.json({ limit: '1mb' }));

app.get('/api/health', route(async (_req, res) => {
  await rows('SELECT 1');
  res.json({ status: 'ok', database: 'hawt_pos' });
}));

// Authentication
app.get('/api/auth/setup-status', route(async (_req, res) => {
  const [admin] = await rows("SELECT id FROM users WHERE role = 'admin' LIMIT 1");
  res.json({ adminExists: Boolean(admin) });
}));

app.post('/api/auth/setup-admin', route(async (req, res) => {
  const username = typeof req.body?.username === 'string' ? req.body.username.trim().toLowerCase() : '';
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';

  if (!/^[a-z0-9._-]{1,50}$/.test(username)) {
    throw new HttpError(400, 'Username may contain lowercase letters, digits, dots, underscores, and hyphens.');
  }
  if (!name || name.length > 100) {
    throw new HttpError(400, 'Admin name is required and must be at most 100 characters.');
  }
  if (password.length < 8 || password.length > 200) {
    throw new HttpError(400, 'Password must contain 8 to 200 characters.');
  }

  const connection = await pool.getConnection();
  let lockAcquired = false;
  let transactionStarted = false;
  try {
    const [lock] = await rows('SELECT GET_LOCK(?, 10) AS acquired', ['hawt_pos.initial_admin_setup'], connection);
    if (number(lock?.acquired) !== 1) throw new HttpError(503, 'Initial admin setup is busy. Please try again.');
    lockAcquired = true;

    await connection.beginTransaction();
    transactionStarted = true;
    const [adminLimit] = await rows(
      "SELECT value FROM app_config WHERE config_key = 'limit.max_admin_users' FOR UPDATE",
      [],
      connection,
    );
    if (!adminLimit) throw new HttpError(500, 'The admin user limit is missing from app_config.');

    const admins = await rows("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], connection);
    if (admins.length) throw new HttpError(409, 'An admin account already exists.');

    const activeAdmins = await rows(
      "SELECT COUNT(*) AS total FROM users WHERE role = 'admin' AND is_active = 1",
      [],
      connection,
    );
    const maximumAdmins = Number(adminLimit.value);
    if (maximumAdmins !== -1 && number(activeAdmins[0]?.total) >= maximumAdmins) {
      throw new HttpError(403, 'The active admin user limit has been reached.');
    }

    const existingUsername = await rows('SELECT id FROM users WHERE username = ? LIMIT 1', [username], connection);
    if (existingUsername.length) throw new HttpError(409, 'That username already exists.');

    const passwordHash = await bcrypt.hash(password, 12);
    await rows(
      'INSERT INTO users (name, username, password_hash, role, is_active) VALUES (?, ?, ?, ?, 1)',
      [name, username, passwordHash, 'admin'],
      connection,
    );
    await connection.commit();
    transactionStarted = false;
    res.status(201).json({ created: true });
  } catch (error) {
    if (transactionStarted) await connection.rollback();
    throw error;
  } finally {
    if (lockAcquired) {
      try {
        await rows('SELECT RELEASE_LOCK(?)', ['hawt_pos.initial_admin_setup'], connection);
      } catch (error) {
        connection.destroy();
        throw error;
      }
    }
    connection.release();
  }
}));

app.post('/api/auth/login', route(async (req, res) => {
  const username = typeof req.body?.username === 'string' ? req.body.username.trim().toLowerCase() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!username || !password || username.length > 50) {
    throw new HttpError(400, 'Enter your username and password.');
  }

  const results = await rows(
    `SELECT id, name, username, password_hash, role, is_active, inventory_notifications,
            failed_login_count, locked_until
       FROM users WHERE username = ? LIMIT 1`,
    [username],
  );
  const found = results[0];
  const locked = found?.locked_until && new Date(dateIso(found.locked_until)).getTime() > Date.now();
  const passwordMatches = found ? await bcrypt.compare(password, found.password_hash) : false;
  const valid = Boolean(found && found.is_active && !locked && passwordMatches);

  await transaction(async (connection) => {
    await rows(
      `INSERT INTO login_attempts
         (username, user_id, success, failure_reason, ip_address, user_agent)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        username,
        found?.id ?? null,
        valid ? 1 : 0,
        valid ? null : !found ? 'unknown_user' : locked ? 'locked' : !found.is_active ? 'inactive' : 'bad_password',
        req.ip,
        (req.get('user-agent') ?? '').slice(0, 255),
      ],
      connection,
    );
    if (found && valid) {
      await rows(
        'UPDATE users SET failed_login_count = 0, locked_until = NULL, last_login_at = UTC_TIMESTAMP() WHERE id = ?',
        [found.id],
        connection,
      );
    } else if (found && found.is_active && !locked) {
      const nextFailures = number(found.failed_login_count) + 1;
      const lockedUntil = nextFailures >= 5 ? new Date(Date.now() + 15 * 60 * 1000) : null;
      await rows(
        'UPDATE users SET failed_login_count = ?, locked_until = ? WHERE id = ?',
        [nextFailures, lockedUntil, found.id],
        connection,
      );
    }
  });

  if (!valid) throw new HttpError(401, 'Wrong username or password.');

  const replaceSession = req.body?.replace_session === true;
  const token = randomBytes(32).toString('hex');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const { previousSessions, authenticatedUser } = await transaction(async (connection) => {
    const [lockedUser] = await rows(
      `SELECT id, name, username, password_hash, role, is_active, inventory_notifications, locked_until
         FROM users WHERE id = ? FOR UPDATE`,
      [found.id],
      connection,
    );
    if (
      !lockedUser ||
      !lockedUser.is_active ||
      (lockedUser.locked_until && new Date(dateIso(lockedUser.locked_until)).getTime() > Date.now()) ||
      !(await bcrypt.compare(password, lockedUser.password_hash))
    ) {
      throw new HttpError(401, 'Wrong username or password.');
    }
    const activeSessions = await rows(
      `SELECT id, token_hash FROM user_sessions
        WHERE user_id = ? AND revoked_at IS NULL AND expires_at > UTC_TIMESTAMP()
        FOR UPDATE`,
      [found.id],
      connection,
    );
    if (activeSessions.length && !replaceSession) {
      throw new HttpError(
        409,
        'This account is already signed in elsewhere.',
        'SESSION_EXISTS',
      );
    }
    if (activeSessions.length) {
      await rows(
        `UPDATE user_sessions SET revoked_at = UTC_TIMESTAMP()
          WHERE user_id = ? AND revoked_at IS NULL AND expires_at > UTC_TIMESTAMP()`,
        [found.id],
        connection,
      );
      await rows(
        `UPDATE orders SET locked_by = NULL, locked_at = NULL, lock_expires_at = NULL
          WHERE locked_by = ?`,
        [found.id],
        connection,
      );
    }
    await rows(
      `INSERT INTO user_sessions (user_id, token_hash, user_agent, ip_address, expires_at)
       VALUES (?, ?, ?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 7 DAY))`,
      [found.id, tokenHash, (req.get('user-agent') ?? '').slice(0, 255), req.ip],
      connection,
    );
    return {
      previousSessions: activeSessions,
      authenticatedUser: {
        ...lockedUser,
        features: await userFeatures(lockedUser.id, connection),
      },
    };
  });
  if (previousSessions.length) {
    io.to(`user:${number(found.id)}`).emit('session:revoked');
    emitOrderEvent('order:unlocked');
  }
  setSessionCookie(res, token);
  res.json({ user: publicUser(authenticatedUser) });
}));

app.post('/api/auth/logout', requireAuth, route(async (req, res) => {
  const token = cookieValue(req, 'pos_session');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  await rows('UPDATE user_sessions SET revoked_at = UTC_TIMESTAMP() WHERE token_hash = ?', [tokenHash]);
  await rows(
    `UPDATE orders SET locked_by = NULL, locked_at = NULL, lock_expires_at = NULL
      WHERE locked_by = ?`,
    [req.user.id],
  );
  clearSessionCookie(res);
  emitOrderEvent('order:unlocked');
  res.status(204).end();
}));

app.get('/api/auth/me', requireAuth, route(async (req, res) => {
  res.json({ user: req.user });
}));

// User management
app.get('/api/users', requireAuth, requireAdmin, route(async (_req, res) => {
  const result = await rows(
    'SELECT id, name, username, role, is_active, inventory_notifications FROM users ORDER BY role, name',
  );
  res.json(await Promise.all(result.map(async (user) =>
    publicUser({ ...user, features: await userFeatures(user.id) }),
  )));
}));

app.get('/api/users/capacity', requireAuth, requireAdmin, route(async (_req, res) => {
  const result = await rows(
    `SELECT role, COUNT(*) AS total
       FROM users WHERE is_active = 1 GROUP BY role`,
  );
  const counts = Object.fromEntries(result.map((row) => [row.role, number(row.total)]));
  const adminMax = await userCapacity('admin', pool);
  const staffMax = await userCapacity('staff', pool);
  res.json(userCapacityResponse(counts.admin ?? 0, counts.staff ?? 0, adminMax, staffMax));
}));

app.post('/api/users', requireAuth, requireAdmin, route(async (req, res) => {
  const name = requiredText(req.body?.name, 'Name', 100);
  const username = requiredText(req.body?.username, 'Username', 50).toLowerCase();
  const password = req.body?.password;
  if (typeof password !== 'string' || password.length > 200) {
    throw new HttpError(400, 'Password is required and must be at most 200 characters.');
  }
  const role = req.body?.role;
  const isActive = req.body?.is_active !== false;
  const inventoryNotifications = req.body?.inventory_notifications === undefined
    ? false
    : booleanValue(req.body.inventory_notifications, 'inventory_notifications');
  if (!['admin', 'staff'].includes(role)) throw new HttpError(400, 'Role must be admin or staff.');
  if (password.length < 8) throw new HttpError(400, 'Password must be at least 8 characters.');
  const features = role === 'staff'
    ? req.body?.features === undefined ? [] : parseUserFeatures(req.body.features)
    : [];
  const passwordHash = await bcrypt.hash(password, 12);

  const id = await transaction(async (connection) => {
    if (isActive) await assertUserCapacity(role, connection);
    const result = await rows(
      `INSERT INTO users (name, username, password_hash, role, is_active, inventory_notifications, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [name, username, passwordHash, role, isActive ? 1 : 0, inventoryNotifications ? 1 : 0, req.user.id],
      connection,
    );
    for (const feature of features) {
      await rows(
        'INSERT INTO user_features (user_id, feature_key) VALUES (?, ?)',
        [result.insertId, feature],
        connection,
      );
    }
    return number(result.insertId);
  });
  io.to(`user:${id}`).emit('permissions:updated');
  await emitInventoryLowStock();
  res.status(201).json(await userWithFeatures(id));
}));

app.patch('/api/users/:id', requireAuth, requireAdmin, route(async (req, res) => {
  const id = parseId(req.params.id);
  const [existing] = await rows(
    'SELECT id, name, username, role, is_active, inventory_notifications FROM users WHERE id = ?',
    [id],
  );
  if (!existing) throw new HttpError(404, 'User not found.');
  if (id === req.user.id && (req.body?.is_active === false || req.body?.role === 'staff')) {
    throw new HttpError(400, 'You cannot deactivate or demote your own account.');
  }
  const name = req.body?.name === undefined ? existing.name : requiredText(req.body.name, 'Name', 100);
  const username = req.body?.username === undefined
    ? existing.username
    : requiredText(req.body.username, 'Username', 50).toLowerCase();
  const role = req.body?.role === undefined ? existing.role : req.body.role;
  const isActive = req.body?.is_active === undefined ? Boolean(existing.is_active) : req.body.is_active;
  const inventoryNotifications = req.body?.inventory_notifications === undefined
    ? Boolean(existing.inventory_notifications)
    : booleanValue(req.body.inventory_notifications, 'inventory_notifications');
  const password = req.body?.password;
  if (!['admin', 'staff'].includes(role)) throw new HttpError(400, 'Role must be admin or staff.');
  if (typeof isActive !== 'boolean') throw new HttpError(400, 'is_active must be true or false.');
  if (password !== undefined && (typeof password !== 'string' || password.length < 8)) {
    throw new HttpError(400, 'Password must be at least 8 characters.');
  }
  const existingFeatures = await userFeatures(id);
  const features = role === 'admin'
    ? []
    : req.body?.features === undefined
      ? existingFeatures
      : parseUserFeatures(req.body.features);
  const hash = password ? await bcrypt.hash(password, 12) : null;

  await transaction(async (connection) => {
    if (isActive && (!existing.is_active || role !== existing.role)) {
      await assertUserCapacity(role, connection);
    }
    await assertNotLastAdmin(id, role, isActive, connection);
    await rows(
      `UPDATE users
          SET name = ?, username = ?, role = ?, is_active = ?, inventory_notifications = ?,
              password_hash = COALESCE(?, password_hash)
        WHERE id = ?`,
      [name, username, role, isActive ? 1 : 0, inventoryNotifications ? 1 : 0, hash, id],
      connection,
    );
    await rows('DELETE FROM user_features WHERE user_id = ?', [id], connection);
    for (const feature of features) {
      await rows(
        'INSERT INTO user_features (user_id, feature_key) VALUES (?, ?)',
        [id, feature],
        connection,
      );
    }
    if (hash) {
      const token = id === req.user.id ? cookieValue(req, 'pos_session') : null;
      const currentTokenHash = token ? createHash('sha256').update(token).digest('hex') : '';
      await rows(
        `UPDATE user_sessions SET revoked_at = UTC_TIMESTAMP()
          WHERE user_id = ? AND revoked_at IS NULL AND token_hash <> ?`,
        [id, currentTokenHash],
        connection,
      );
      await rows(
        `UPDATE orders SET locked_by = NULL, locked_at = NULL, lock_expires_at = NULL
          WHERE locked_by = ?`,
        [id],
        connection,
      );
    }
    if (!isActive) {
      await rows(
        'UPDATE user_sessions SET revoked_at = UTC_TIMESTAMP() WHERE user_id = ? AND revoked_at IS NULL',
        [id],
        connection,
      );
      await rows(
        `UPDATE orders SET locked_by = NULL, locked_at = NULL, lock_expires_at = NULL
          WHERE locked_by = ?`,
        [id],
        connection,
      );
    }
  });
  io.to(`user:${id}`).emit('permissions:updated');
  await emitInventoryLowStock();
  res.json(await userWithFeatures(id));
}));

app.delete('/api/users/:id', requireAuth, requireAdmin, route(async (req, res) => {
  const id = parseId(req.params.id);
  if (id === req.user.id) throw new HttpError(400, 'You cannot delete your own account.');
  await transaction(async (connection) => {
    const [user] = await rows('SELECT id, role, is_active FROM users WHERE id = ? FOR UPDATE', [id], connection);
    if (!user) throw new HttpError(404, 'User not found.');
    await assertNotLastAdmin(id, 'staff', false, connection);
    await rows('UPDATE users SET is_active = 0 WHERE id = ?', [id], connection);
    await rows(
      'UPDATE user_sessions SET revoked_at = UTC_TIMESTAMP() WHERE user_id = ? AND revoked_at IS NULL',
      [id],
      connection,
    );
    await rows(
      'UPDATE orders SET locked_by = NULL, locked_at = NULL, lock_expires_at = NULL WHERE locked_by = ?',
      [id],
      connection,
    );
  });
  emitOrderEvent('order:unlocked');
  res.status(204).end();
}));

// Menu and images
app.get('/api/documents/:id', requireAuth, route(async (req, res) => {
  const id = parseId(req.params.id, 'document id');
  const [file] = await rows(
    `SELECT d.mime_type, d.original_name, b.content
       FROM documents d JOIN document_blobs b ON b.document_id = d.id
      WHERE d.id = ? AND d.deleted_at IS NULL`,
    [id],
  );
  if (!file) throw new HttpError(404, 'Image not found.');
  res.type(file.mime_type).set('Cache-Control', 'private, max-age=3600').send(file.content);
}));

app.get('/api/menu', requireAuth, route(async (req, res) => {
  const adminView = req.user.role === 'admin' || req.user.features.includes('menu');
  const categories = await rows(
    `SELECT id, name, sort_order, is_active FROM categories
      ${adminView ? '' : 'WHERE is_active = 1'}
      ORDER BY sort_order, name`,
  );
  const items = await rows(
    `SELECT mi.id, mi.category_id, mi.name, mi.description, mi.price,
            mi.meal_available, mi.meal_price,
            mi.prep_time_minutes, mi.image_document_id, mi.is_available, c.is_active AS category_is_active
       FROM menu_items mi
       JOIN categories c ON c.id = mi.category_id
      WHERE mi.is_active = 1 ${adminView ? '' : 'AND c.is_active = 1'}
      ORDER BY mi.sort_order, mi.name`,
  );
  const recipeRows = await rows(
    `SELECT r.menu_item_id, r.inventory_item_id, i.item_name, i.unit,
            r.quantity_per_sale / u.conversion_to_base AS quantity_per_sale
       FROM inventory_recipes r
       JOIN inventory_items i ON i.id = r.inventory_item_id
       JOIN inventory_units u ON u.unit_code = i.unit_code
      ORDER BY i.item_name`,
  );
  const mealRows = await rows(
    `SELECT meal.menu_item_id, meal.drink_inventory_item_id,
            meal.drink_quantity / drink_unit.conversion_to_base AS drink_quantity,
            drink.unit AS drink_unit, fries.id AS fries_menu_item_id, fries.name AS fries_menu_item_name
       FROM menu_item_meals meal
       JOIN inventory_items drink ON drink.id = meal.drink_inventory_item_id
       JOIN inventory_units drink_unit ON drink_unit.unit_code = drink.unit_code
       JOIN menu_items fries ON fries.id = meal.fries_menu_item_id`,
  );
  const ingredientsByMenuItem = new Map();
  for (const recipe of recipeRows) {
    const ingredients = ingredientsByMenuItem.get(number(recipe.menu_item_id)) ?? [];
    ingredients.push({
      inventory_item_id: number(recipe.inventory_item_id),
      item_name: recipe.item_name,
      unit: recipe.unit,
      quantity_per_sale: number(recipe.quantity_per_sale),
    });
    ingredientsByMenuItem.set(number(recipe.menu_item_id), ingredients);
  }
  const mealsByMenuItem = new Map(mealRows.map((meal) => [number(meal.menu_item_id), meal]));
  res.json({
    categories: categories.map((category) => ({
      id: number(category.id),
      name: category.name,
      sort_order: number(category.sort_order),
      is_active: Boolean(category.is_active),
    })),
    items: items.map((item) => ({
      id: number(item.id),
      category_id: number(item.category_id),
      name: item.name,
      description: item.description ?? undefined,
      image_url: item.image_document_id ? `/api/documents/${number(item.image_document_id)}` : undefined,
      price: number(item.price),
      meal_available: Boolean(item.meal_available),
      meal_price: number(item.meal_price),
      ingredients: ingredientsByMenuItem.get(number(item.id)) ?? [],
      meal_drink_inventory_item_id: mealsByMenuItem.has(number(item.id))
        ? number(mealsByMenuItem.get(number(item.id)).drink_inventory_item_id)
        : null,
      meal_drink_quantity: mealsByMenuItem.has(number(item.id))
        ? number(mealsByMenuItem.get(number(item.id)).drink_quantity)
        : null,
      meal_drink_unit: mealsByMenuItem.get(number(item.id))?.drink_unit ?? null,
      meal_fries_menu_item_id: mealsByMenuItem.has(number(item.id))
        ? number(mealsByMenuItem.get(number(item.id)).fries_menu_item_id)
        : null,
      meal_fries_menu_item_name: mealsByMenuItem.get(number(item.id))?.fries_menu_item_name ?? null,
      prep_time_minutes: number(item.prep_time_minutes),
      is_available: Boolean(item.is_available),
      category_is_active: Boolean(item.category_is_active),
    })),
  });
}));

app.post('/api/menu/categories', requireAuth, requireFeature('menu'), route(async (req, res) => {
  const name = requiredText(req.body?.name, 'Category name', 100);
  const [nextSort] = await rows('SELECT COALESCE(MAX(sort_order), 0) + 1 AS sort_order FROM categories');
  const result = await rows(
    'INSERT INTO categories (name, sort_order) VALUES (?, ?)',
    [name, number(nextSort.sort_order)],
  );
  const category = {
    id: number(result.insertId),
    name,
    sort_order: number(nextSort.sort_order),
    is_active: true,
  };
  emitOrderEvent('menu:updated');
  res.status(201).json(category);
}));

app.patch('/api/menu/categories/:id', requireAuth, requireFeature('menu'), route(async (req, res) => {
  const id = parseId(req.params.id, 'category id');
  const hasName = req.body?.name !== undefined;
  const hasActive = req.body?.is_active !== undefined;
  if (!hasName && !hasActive) throw new HttpError(400, 'Provide a category name or is_active value.');
  const name = hasName ? requiredText(req.body.name, 'Category name', 100) : undefined;
  if (hasActive && typeof req.body.is_active !== 'boolean') {
    throw new HttpError(400, 'is_active must be true or false.');
  }
  const [existing] = await rows(
    'SELECT id, name, sort_order, is_active FROM categories WHERE id = ?',
    [id],
  );
  if (!existing) throw new HttpError(404, 'Category not found.');
  await rows(
    'UPDATE categories SET name = ?, is_active = ? WHERE id = ?',
    [name ?? existing.name, hasActive ? (req.body.is_active ? 1 : 0) : existing.is_active, id],
  );
  const category = {
    id,
    name: name ?? existing.name,
    sort_order: number(existing.sort_order),
    is_active: hasActive ? req.body.is_active : Boolean(existing.is_active),
  };
  emitOrderEvent('menu:updated');
  res.json(category);
}));

app.delete('/api/menu/categories/:id', requireAuth, requireFeature('menu'), route(async (req, res) => {
  const id = parseId(req.params.id, 'category id');
  const result = await rows(
    'UPDATE categories SET is_active = 0 WHERE id = ? AND is_active = 1',
    [id],
  );
  if (!result.affectedRows) throw new HttpError(404, 'Active category not found.');
  emitOrderEvent('menu:updated');
  res.status(204).end();
}));

app.post('/api/menu/items', requireAuth, requireFeature('menu'), upload.single('image'), route(async (req, res) => {
  const categoryId = parseId(req.body?.category_id, 'category id');
  const name = requiredText(req.body?.name, 'Item name', 150);
  const description = typeof req.body?.description === 'string' ? req.body.description.trim() : null;
  const price = Number(req.body?.price);
  const mealAvailable = booleanValue(req.body?.meal_available ?? false, 'meal_available');
  const mealPrice = Number(req.body?.meal_price ?? 0);
  const prepTime = Number(req.body?.prep_time_minutes);
  if (!Number.isFinite(price) || price <= 0) throw new HttpError(400, 'Price must be greater than zero.');
  if (!Number.isFinite(mealPrice) || mealPrice < 0) throw new HttpError(400, 'Meal price must be zero or greater.');
  if (!Number.isInteger(prepTime) || prepTime < 0 || prepTime > 65535) {
    throw new HttpError(400, 'Prep time must be a whole number of minutes.');
  }
  const [category] = await rows('SELECT id FROM categories WHERE id = ? AND is_active = 1', [categoryId]);
  if (!category) throw new HttpError(400, 'Category not found.');
  const parsedIngredients = await normalizeMenuIngredients(req.body?.ingredients);
  const ingredients = parsedIngredients ?? [];
  const mealConfig = mealAvailable ? await normalizeMealConfig(req.body, 0) : null;
  const imageId = req.file ? await saveImage(req.file, req.user.id) : null;
  const itemId = await transaction(async (connection) => {
    const result = await rows(
      `INSERT INTO menu_items
         (category_id, name, description, price, meal_available, meal_price,
          prep_time_minutes, image_document_id, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [categoryId, name, description, price, mealAvailable ? 1 : 0, mealAvailable ? mealPrice : 0,
        prepTime, imageId, req.user.id],
      connection,
    );
    const id = number(result.insertId);
    await saveMenuConfiguration(id, ingredients, mealConfig, connection);
    if (imageId) {
      await rows('UPDATE documents SET entity_id = ? WHERE id = ?', [id, imageId], connection);
    }
    return id;
  });
  emitOrderEvent('menu:updated');
  res.status(201).json(await menuItemResponse(itemId));
}));

app.patch('/api/menu/items/:id', requireAuth, requireFeature('menu'), upload.single('image'), route(async (req, res) => {
  const id = parseId(req.params.id);
  const [existing] = await rows(
    `SELECT id, category_id, name, description, price, meal_available, meal_price, prep_time_minutes,
            image_document_id, is_available
       FROM menu_items WHERE id = ? AND is_active = 1`,
    [id],
  );
  if (!existing) throw new HttpError(404, 'Menu item not found.');
  const categoryId = req.body?.category_id === undefined ? number(existing.category_id) : parseId(req.body.category_id, 'category id');
  const name = req.body?.name === undefined ? existing.name : requiredText(req.body.name, 'Item name', 150);
  const description = req.body?.description === undefined
    ? existing.description
    : String(req.body.description).trim() || null;
  const price = req.body?.price === undefined ? number(existing.price) : Number(req.body.price);
  const mealAvailable = req.body?.meal_available === undefined
    ? Boolean(existing.meal_available)
    : booleanValue(req.body.meal_available, 'meal_available');
  const mealPrice = req.body?.meal_price === undefined
    ? number(existing.meal_price)
    : Number(req.body.meal_price);
  const prepTime = req.body?.prep_time_minutes === undefined
    ? number(existing.prep_time_minutes)
    : Number(req.body.prep_time_minutes);
  const isAvailable = req.body?.is_available === undefined
    ? Boolean(existing.is_available)
    : req.body.is_available === 'true' ? true
      : req.body.is_available === 'false' ? false
        : req.body.is_available;
  if (!Number.isFinite(price) || price <= 0) throw new HttpError(400, 'Price must be greater than zero.');
  if (!Number.isFinite(mealPrice) || mealPrice < 0) throw new HttpError(400, 'Meal price must be zero or greater.');
  if (!Number.isInteger(prepTime) || prepTime < 0 || prepTime > 65535) {
    throw new HttpError(400, 'Prep time must be a whole number of minutes.');
  }
  if (typeof isAvailable !== 'boolean' && isAvailable !== 0 && isAvailable !== 1) {
    throw new HttpError(400, 'is_available must be true or false.');
  }
  const [category] = await rows('SELECT id FROM categories WHERE id = ? AND is_active = 1', [categoryId]);
  if (!category) throw new HttpError(400, 'Category not found.');
  const ingredients = await normalizeMenuIngredients(req.body?.ingredients);
  const mealConfigProvided = [
    'meal_drink_inventory_item_id',
    'meal_drink_quantity',
    'meal_fries_menu_item_id',
  ].some((key) => req.body?.[key] !== undefined);
  const mealConfig = !mealAvailable
    ? null
    : mealConfigProvided
      ? await normalizeMealConfig(req.body, id)
      : undefined;
  const imageId = req.file ? await saveImage(req.file, req.user.id, id) : existing.image_document_id;
  await transaction(async (connection) => {
    await rows(
      `UPDATE menu_items
          SET category_id = ?, name = ?, description = ?, price = ?,
              meal_available = ?, meal_price = ?, prep_time_minutes = ?,
              image_document_id = ?, is_available = ?
        WHERE id = ?`,
      [categoryId, name, description, price, mealAvailable ? 1 : 0,
        mealAvailable ? mealPrice : 0, prepTime, imageId, isAvailable ? 1 : 0, id],
      connection,
    );
    await saveMenuConfiguration(id, ingredients, mealConfig, connection);
  });
  if (req.file && existing.image_document_id) {
    await rows('UPDATE documents SET deleted_at = UTC_TIMESTAMP() WHERE id = ?', [existing.image_document_id]);
  }
  emitOrderEvent('menu:updated');
  res.json(await menuItemResponse(id));
}));

app.delete('/api/menu/items/:id', requireAuth, requireFeature('menu'), route(async (req, res) => {
  const id = parseId(req.params.id);
  await transaction(async (connection) => {
    const [item] = await rows(
      'SELECT id FROM menu_items WHERE id = ? AND is_active = 1 FOR UPDATE',
      [id],
      connection,
    );
    if (!item) throw new HttpError(404, 'Menu item not found.');
    await rows(
      'UPDATE menu_items SET is_active = 0, is_available = 0 WHERE id = ?',
      [id],
      connection,
    );
    await rows('DELETE FROM production_plan WHERE menu_item_id = ?', [id], connection);
  });
  emitOrderEvent('menu:updated');
  res.status(204).end();
}));

// Inventory
app.get('/api/vendors', requireAuth, requireAdmin, route(async (_req, res) => {
  const vendors = await rows(
    `SELECT v.id, v.vendor_name, v.contact_name, v.phone, v.email, v.address,
            COUNT(i.id) AS assigned_item_count
       FROM vendors v
       LEFT JOIN inventory_items i ON i.default_vendor_id = v.id
      GROUP BY v.id, v.vendor_name, v.contact_name, v.phone, v.email, v.address
      ORDER BY v.vendor_name`,
  );
  res.json(vendors.map(publicVendor));
}));

app.post('/api/vendors', requireAuth, requireAdmin, route(async (req, res) => {
  const vendor = vendorPayload(req.body);
  const [duplicate] = await rows('SELECT id FROM vendors WHERE vendor_name = ?', [vendor.vendor_name]);
  if (duplicate) throw new HttpError(409, 'A vendor with this name already exists.');
  const result = await rows(
    `INSERT INTO vendors (vendor_name, contact_name, phone, email, address)
     VALUES (?, ?, ?, ?, ?)`,
    [vendor.vendor_name, vendor.contact_name, vendor.phone, vendor.email, vendor.address],
  );
  res.status(201).json(publicVendor({ ...vendor, id: result.insertId, assigned_item_count: 0 }));
}));

app.put('/api/vendors/:id', requireAuth, requireAdmin, route(async (req, res) => {
  const id = parseId(req.params.id, 'vendor id');
  const vendor = vendorPayload(req.body);
  const [existing] = await rows('SELECT id FROM vendors WHERE id = ?', [id]);
  if (!existing) throw new HttpError(404, 'Vendor not found.');
  const [duplicate] = await rows('SELECT id FROM vendors WHERE vendor_name = ? AND id <> ?', [vendor.vendor_name, id]);
  if (duplicate) throw new HttpError(409, 'A vendor with this name already exists.');
  await rows(
    `UPDATE vendors
        SET vendor_name = ?, contact_name = ?, phone = ?, email = ?, address = ?
      WHERE id = ?`,
    [vendor.vendor_name, vendor.contact_name, vendor.phone, vendor.email, vendor.address, id],
  );
  const [updated] = await rows(
    `SELECT v.id, v.vendor_name, v.contact_name, v.phone, v.email, v.address,
            COUNT(i.id) AS assigned_item_count
       FROM vendors v
       LEFT JOIN inventory_items i ON i.default_vendor_id = v.id
      WHERE v.id = ?
      GROUP BY v.id, v.vendor_name, v.contact_name, v.phone, v.email, v.address`,
    [id],
  );
  res.json(publicVendor(updated));
}));

app.get('/api/inventory/summary', requireAuth, route(async (_req, res) => {
  res.json(await inventorySummary());
}));

app.get('/api/inventory/ingredients', requireAuth, requireFeature('menu'), route(async (_req, res) => {
  const ingredients = await rows(
    `SELECT i.id, i.item_name, i.unit, i.unit_code
       FROM inventory_items i ORDER BY i.item_name`,
  );
  res.json(ingredients.map((item) => ({
    id: number(item.id),
    item_name: item.item_name,
    unit: item.unit,
    unit_code: item.unit_code,
  })));
}));

app.get('/api/inventory', requireAuth, requireAdmin, route(async (_req, res) => {
  const summary = await inventorySummary();
  const purchases = await rows(
    `SELECT p.id, p.inventory_item_id, p.vendor_id, v.vendor_name, p.item_name, p.quantity,
            p.unit, p.purchase_unit_code, p.unit_cost, p.purchased_at
       FROM inventory_purchases p
       LEFT JOIN vendors v ON v.id = p.vendor_id
      ORDER BY p.purchased_at DESC, p.id DESC`,
  );
  const units = await rows(
    `SELECT unit_code, unit_name, symbol, dimension, base_unit_code, conversion_to_base, is_custom
       FROM inventory_units ORDER BY dimension, unit_name`,
  );
  res.json({
    items: summary.items,
    units: units.map((unit) => ({
      unit_code: unit.unit_code,
      unit_name: unit.unit_name,
      symbol: unit.symbol,
      dimension: unit.dimension,
      base_unit_code: unit.base_unit_code,
      conversion_to_base: number(unit.conversion_to_base),
      is_custom: Boolean(unit.is_custom),
    })),
    purchases: purchases.map((purchase) => ({
      id: number(purchase.id),
      inventory_item_id: number(purchase.inventory_item_id),
      vendor_id: purchase.vendor_id === null ? null : number(purchase.vendor_id),
      vendor_name: purchase.vendor_name ?? null,
      item_name: purchase.item_name,
      quantity: number(purchase.quantity),
      unit: purchase.unit,
      purchase_unit_code: purchase.purchase_unit_code,
      unit_cost: number(purchase.unit_cost),
      purchased_at: dateIso(purchase.purchased_at),
    })),
    production_plan: await inventoryProductionPlan(),
  });
}));

app.post('/api/inventory/units', requireAuth, requireAdmin, route(async (req, res) => {
  const unitName = requiredText(req.body?.unit_name, 'Unit name', 80);
  const symbol = requiredText(req.body?.symbol, 'Unit symbol', 24);
  const basedOnCode = requiredText(req.body?.based_on_unit_code, 'Base unit', 64);
  const equivalent = Number(req.body?.equivalent_quantity);
  if (!Number.isFinite(equivalent) || equivalent <= 0) {
    throw new HttpError(400, 'Equivalent quantity must be greater than zero.');
  }
  const [base] = await rows(
    'SELECT unit_code, dimension, base_unit_code, conversion_to_base FROM inventory_units WHERE unit_code = ?',
    [basedOnCode],
  );
  if (!base) throw new HttpError(400, 'Choose a valid unit for the conversion.');
  const rootCode = base.base_unit_code ?? base.unit_code;
  const unitCode = `custom-${symbol.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
  if (unitCode === 'custom-') throw new HttpError(400, 'Unit symbol must contain letters or numbers.');
  await rows(
    `INSERT INTO inventory_units
       (unit_code, unit_name, symbol, dimension, base_unit_code, conversion_to_base, is_custom)
     VALUES (?, ?, ?, ?, ?, ?, 1)`,
    [unitCode, unitName, symbol, base.dimension, rootCode, equivalent * number(base.conversion_to_base)],
  );
  const unit = {
    unit_code: unitCode,
    unit_name: unitName,
    symbol,
    dimension: base.dimension,
    base_unit_code: rootCode,
    conversion_to_base: equivalent * number(base.conversion_to_base),
    is_custom: true,
  };
  res.status(201).json(unit);
}));

app.post('/api/inventory/items', requireAuth, requireAdmin, route(async (req, res) => {
  const itemName = requiredText(req.body?.item_name, 'Ingredient', 120);
  const unitCode = requiredText(req.body?.unit_code, 'Unit', 64);
  const vendorId = optionalId(req.body?.vendor_id, 'vendor id');
  const unitCost = Number(req.body?.unit_cost);
  const minimumQuantity = Number(req.body?.minimum_quantity);
  if (!Number.isFinite(unitCost) || unitCost < 0) throw new HttpError(400, 'Unit price cannot be negative.');
  if (!Number.isFinite(minimumQuantity) || minimumQuantity < 0) {
    throw new HttpError(400, 'Minimum quantity must be zero or greater.');
  }
  const [unit] = await rows('SELECT symbol FROM inventory_units WHERE unit_code = ?', [unitCode]);
  if (!unit) throw new HttpError(400, 'Choose a valid inventory unit.');
  if (vendorId !== null) {
    const [vendor] = await rows('SELECT id FROM vendors WHERE id = ?', [vendorId]);
    if (!vendor) throw new HttpError(400, 'Choose an existing vendor.');
  }
  const result = await rows(
    `INSERT INTO inventory_items (item_name, unit, unit_code, default_vendor_id, unit_cost, minimum_quantity)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [itemName, unit.symbol, unitCode, vendorId, unitCost, minimumQuantity],
  );
  const summary = await inventorySummary();
  await emitInventoryLowStock();
  res.status(201).json(summary.items.find((item) => item.id === number(result.insertId)));
}));

app.put('/api/inventory/items/:id', requireAuth, requireAdmin, route(async (req, res) => {
  const id = parseId(req.params.id, 'inventory item id');
  const itemName = requiredText(req.body?.item_name, 'Ingredient', 120);
  const unitCode = requiredText(req.body?.unit_code, 'Unit', 64);
  const vendorId = optionalId(req.body?.vendor_id, 'vendor id');
  const unitCost = Number(req.body?.unit_cost);
  const minimumQuantity = Number(req.body?.minimum_quantity);
  if (!Number.isFinite(unitCost) || unitCost < 0) throw new HttpError(400, 'Unit price cannot be negative.');
  if (!Number.isFinite(minimumQuantity) || minimumQuantity < 0) {
    throw new HttpError(400, 'Minimum quantity must be zero or greater.');
  }
  await transaction(async (connection) => {
    const [item] = await rows(
      `SELECT i.id, u.dimension AS old_dimension
         FROM inventory_items i JOIN inventory_units u ON u.unit_code = i.unit_code
        WHERE i.id = ? FOR UPDATE`,
      [id],
      connection,
    );
    if (!item) throw new HttpError(404, 'Inventory item not found.');
    const [unit] = await rows('SELECT symbol, dimension FROM inventory_units WHERE unit_code = ?', [unitCode], connection);
    if (!unit) throw new HttpError(400, 'Choose a valid inventory unit.');
    if (vendorId !== null) {
      const [vendor] = await rows('SELECT id FROM vendors WHERE id = ?', [vendorId], connection);
      if (!vendor) throw new HttpError(400, 'Choose an existing vendor.');
    }
    if (unit.dimension !== item.old_dimension) {
      throw new HttpError(400, 'An inventory item can only be changed to a unit in the same measurement family.');
    }
    await rows(
      `UPDATE inventory_items
          SET item_name = ?, unit = ?, unit_code = ?, default_vendor_id = ?, unit_cost = ?, minimum_quantity = ?
        WHERE id = ?`,
      [itemName, unit.symbol, unitCode, vendorId, unitCost, minimumQuantity, id],
      connection,
    );
  });
  await emitInventoryLowStock();
  res.status(204).end();
}));

app.post('/api/inventory/purchases', requireAuth, requireAdmin, route(async (req, res) => {
  const entries = req.body?.items;
  if (!Array.isArray(entries) || !entries.length) {
    throw new HttpError(400, 'Add at least one inventory item to this purchase.');
  }
  const normalized = entries.map((entry) => ({
    inventory_item_id: parseId(entry?.inventory_item_id, 'inventory item id'),
    unit_code: requiredText(entry?.unit_code, 'Purchase unit', 64),
    quantity: Number(entry?.quantity),
    unit_cost: Number(entry?.unit_cost),
  }));
  if (normalized.length !== new Set(normalized.map((entry) => entry.inventory_item_id)).size) {
    throw new HttpError(400, 'An inventory item can only be listed once per purchase.');
  }
  if (normalized.some((entry) => !Number.isFinite(entry.quantity) || entry.quantity <= 0)) {
    throw new HttpError(400, 'Purchase quantities must be greater than zero.');
  }
  if (normalized.some((entry) => !Number.isFinite(entry.unit_cost) || entry.unit_cost < 0)) {
    throw new HttpError(400, 'Purchase unit prices cannot be negative.');
  }
  await transaction(async (connection) => {
    for (const entry of normalized) {
      const [item] = await rows(
        `SELECT i.id, i.item_name, i.unit_code, i.default_vendor_id, iu.dimension AS item_dimension,
                pu.symbol AS purchase_symbol, pu.dimension AS purchase_dimension, pu.conversion_to_base
           FROM inventory_items i
           JOIN inventory_units iu ON iu.unit_code = i.unit_code
           JOIN inventory_units pu ON pu.unit_code = ?
          WHERE i.id = ? FOR UPDATE`,
        [entry.unit_code, entry.inventory_item_id],
        connection,
      );
      if (!item) throw new HttpError(404, 'Inventory item or purchase unit not found.');
      if (item.default_vendor_id === null) {
        throw new HttpError(409, `${item.item_name} has no default vendor. Assign a vendor before purchasing it.`);
      }
      if (item.item_dimension !== item.purchase_dimension) {
        throw new HttpError(400, `${item.item_name} must be purchased in a compatible unit.`);
      }
      const conversion = number(item.conversion_to_base);
      await rows(
        `INSERT INTO inventory_purchases
           (inventory_item_id, vendor_id, item_name, quantity, unit, purchase_unit_code, unit_cost,
            base_quantity, base_unit_cost, purchased_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          item.id,
          item.default_vendor_id,
          item.item_name,
          entry.quantity,
          item.purchase_symbol,
          entry.unit_code,
          entry.unit_cost,
          entry.quantity * conversion,
          entry.unit_cost / conversion,
          req.user.id,
        ],
        connection,
      );
    }
  });
  await emitInventoryLowStock();
  res.status(201).json({ recorded: normalized.length });
}));

app.put('/api/inventory/production-plan', requireAuth, requireAdmin, route(async (req, res) => {
  const entries = req.body?.items;
  if (!Array.isArray(entries)) throw new HttpError(400, 'items must be an array.');
  const normalized = entries.map((entry) => ({
    menu_item_id: parseId(entry?.menu_item_id, 'menu item id'),
    use_suggested: entry?.use_suggested === true,
    quantity: entry?.use_suggested === true ? null : Number(entry?.quantity),
  }));
  if (normalized.some((entry) =>
    (!entry.use_suggested && (!Number.isInteger(entry.quantity) || entry.quantity < 0)) ||
    (entry.use_suggested && entry.quantity !== null),
  )) {
    throw new HttpError(400, 'Planned production quantities must be whole numbers of zero or more.');
  }
  const ids = normalized.map((entry) => entry.menu_item_id);
  if (new Set(ids).size !== ids.length) {
    throw new HttpError(400, 'Production plan updates must contain unique menu items.');
  }
  await transaction(async (connection) => {
    if (ids.length) {
      const found = await rows(
        `SELECT mi.id FROM menu_items mi
         JOIN categories c ON c.id = mi.category_id AND c.is_active = 1
         WHERE mi.is_active = 1 AND mi.id IN (${ids.map(() => '?').join(',')})`,
        ids,
        connection,
      );
      if (found.length !== new Set(ids).size) {
        throw new HttpError(400, 'Production plan contains an unknown or disabled menu item.');
      }
    }
    for (const entry of normalized) {
      if (entry.use_suggested) {
        await rows('DELETE FROM production_plan WHERE menu_item_id = ?', [entry.menu_item_id], connection);
      } else {
        await rows(
          `INSERT INTO production_plan (menu_item_id, quantity, updated_by)
           VALUES (?, ?, ?)
           ON DUPLICATE KEY UPDATE quantity = VALUES(quantity), updated_by = VALUES(updated_by)`,
          [entry.menu_item_id, entry.quantity, req.user.id],
          connection,
        );
      }
    }
  });
  res.json(await inventoryProductionPlan());
}));

// Shifts
app.get('/api/shifts/me', requireAuth, route(async (req, res) => {
  await closeExpiredShifts();
  const [shift] = await rows(
    `SELECT id, business_date, started_at FROM mst_shifts
      WHERE user_id = ? AND ended_at IS NULL
      ORDER BY started_at DESC LIMIT 1`,
    [req.user.id],
  );
  res.json({
    business_date: shiftBusinessDate(),
    timezone: SHIFT_TIMEZONE,
    active_shift: shift
      ? {
        id: number(shift.id),
        business_date: String(shift.business_date).slice(0, 10),
        started_at: dateIso(shift.started_at),
      }
      : null,
  });
}));

app.post('/api/shifts/start', requireAuth, route(async (req, res) => {
  await closeExpiredShifts();
  const date = shiftBusinessDate();
  const shiftId = await transaction(async (connection) => {
    await rows('SELECT id FROM users WHERE id = ? FOR UPDATE', [req.user.id], connection);
    const [active] = await rows(
      'SELECT id FROM mst_shifts WHERE user_id = ? AND ended_at IS NULL LIMIT 1 FOR UPDATE',
      [req.user.id],
      connection,
    );
    if (active) throw new HttpError(409, 'Your shift has already started.');
    const result = await rows(
      `INSERT INTO mst_shifts (user_id, business_date, started_at)
       VALUES (?, ?, UTC_TIMESTAMP())`,
      [req.user.id, date],
      connection,
    );
    return number(result.insertId);
  });
  const [shift] = await rows(
    'SELECT id, business_date, started_at FROM mst_shifts WHERE id = ?',
    [shiftId],
  );
  res.status(201).json({
    business_date: date,
    timezone: SHIFT_TIMEZONE,
    active_shift: {
      id: number(shift.id),
      business_date: String(shift.business_date).slice(0, 10),
      started_at: dateIso(shift.started_at),
    },
  });
}));

app.post('/api/shifts/end', requireAuth, route(async (req, res) => {
  await closeExpiredShifts();
  const ended = await transaction(async (connection) => {
    const result = req.user.role === 'admin'
      ? await rows(
        `UPDATE mst_shifts SET ended_at = UTC_TIMESTAMP(), ended_by = ?, end_reason = 'admin'
          WHERE ended_at IS NULL`,
        [req.user.id],
        connection,
      )
      : await rows(
        `UPDATE mst_shifts SET ended_at = UTC_TIMESTAMP(), ended_by = ?, end_reason = 'user'
          WHERE user_id = ? AND ended_at IS NULL`,
        [req.user.id, req.user.id],
        connection,
      );
    if (!result.affectedRows) throw new HttpError(409, 'There is no active shift to end.');
    return number(result.affectedRows);
  });
  res.json({ ended });
}));

// Order management
app.get('/api/orders', requireAuth, route(async (req, res) => {
  const filter = req.user.role === 'admin' ? '' : 'AND created_by = ?';
  const values = req.user.role === 'admin' ? [] : [req.user.id];
  const result = await rows(
    `SELECT id FROM orders
      WHERE status IN ('draft', 'in_progress')
        AND (locked_by IS NULL OR locked_by = ? OR lock_expires_at IS NULL
             OR lock_expires_at <= UTC_TIMESTAMP())
        ${filter}
      ORDER BY updated_at DESC`,
    [req.user.id, ...values],
  );
  res.json(await Promise.all(result.map((order) => getOrder(number(order.id)))));
}));

app.get('/api/orders/all', requireAuth, requireFeature('orders'), route(async (req, res) => {
  const isAdmin = req.user.role === 'admin';
  const result = await rows(
    `SELECT id FROM orders ${isAdmin ? '' : 'WHERE created_by = ?'} ORDER BY updated_at DESC`,
    isAdmin ? [] : [req.user.id],
  );
  res.json(await Promise.all(result.map((order) => getOrder(number(order.id)))));
}));

app.get('/api/orders/kitchen', requireAuth, requireFeature('kitchen'), route(async (_req, res) => {
  const result = await rows('SELECT id FROM orders ORDER BY updated_at DESC');
  res.json(await Promise.all(result.map((order) => getOrder(number(order.id)))));
}));

app.get('/api/customers', requireAuth, route(async (req, res) => {
  const contactNumber = typeof req.query.contact_number === 'string'
    ? req.query.contact_number.trim()
    : '';
  if (!contactNumber || contactNumber.length > 40) {
    throw new HttpError(400, 'Enter a valid contact number.');
  }
  const [customer] = await rows(
    'SELECT contact_number, full_name FROM customer_master WHERE contact_number = ?',
    [contactNumber],
  );
  res.json(customer
    ? { contact_number: customer.contact_number, full_name: customer.full_name }
    : null);
}));

app.get('/api/orders/:id/receipt', requireAuth, requireFeature('orders'), route(async (req, res) => {
  const id = parseId(req.params.id);
  const order = await getOrder(id);
  assertOrderAccess(order, req.user);
  if (order.status !== 'checked_out') throw new HttpError(409, 'Only paid orders have a sale receipt.');
  const payments = await rows(
    'SELECT method, amount, reference FROM payments WHERE order_id = ? ORDER BY id',
    [id],
  );
  res.json({
    order,
    payments: payments.map((payment) => ({
      method: payment.method,
      amount: number(payment.amount),
      reference: payment.reference,
    })),
  });
}));

app.post('/api/orders', requireAuth, requireActiveShift, route(async (req, res) => {
  const orderType = req.body?.order_type;
  if (!['dine_in', 'takeaway', 'delivery'].includes(orderType)) {
    throw new HttpError(400, 'Choose a valid order type.');
  }
  const orderId = await transaction(async (connection) => {
    await lockActiveShift(req.user.id, req.shift.id, connection);
    const [openCount] = await rows(
      `SELECT COUNT(*) AS total FROM orders
        WHERE created_by = ? AND status IN ('draft', 'in_progress')`,
      [req.user.id],
      connection,
    );
    const limitRows = await rows(
      "SELECT value FROM app_config WHERE config_key = 'limit.max_open_orders_per_user'",
      [],
      connection,
    );
    const maxOpen = Number(limitRows[0]?.value ?? 20);
    if (maxOpen !== -1 && number(openCount.total) >= maxOpen) {
      throw new HttpError(409, 'You have reached the maximum number of open orders.');
    }
    const today = req.shift.business_date;
    await rows(
      `INSERT INTO order_counters (counter_date, last_no)
       VALUES (?, 1)
       ON DUPLICATE KEY UPDATE last_no = LAST_INSERT_ID(last_no + 1)`,
      [today],
      connection,
    );
    const [counter] = await rows(
      'SELECT last_no FROM order_counters WHERE counter_date = ? FOR UPDATE',
      [today],
      connection,
    );
    const orderNo = `${today.replace(/-/g, '')}-${String(counter.last_no).padStart(4, '0')}`;
    const result = await rows(
      `INSERT INTO orders
         (order_no, order_type, created_by, locked_by, created_shift_id,
          created_at, updated_at, locked_at, lock_expires_at)
       VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP(), UTC_TIMESTAMP(),
               DATE_ADD(UTC_TIMESTAMP(), INTERVAL ${await readLockTimeout(connection)} MINUTE))`,
      [orderNo, orderType, req.user.id, req.user.id, req.shift.id],
      connection,
    );
    const id = number(result.insertId);
    await logActivity(id, req.user.id, 'order_created', null, connection);
    return id;
  });
  const order = await getOrder(orderId);
  emitOrderEvent('order:updated');
  res.status(201).json(order);
}));

app.get('/api/orders/:id', requireAuth, route(async (req, res) => {
  const order = await getOrder(parseId(req.params.id));
  assertOrderAccess(order, req.user);
  res.json(order);
}));

app.post('/api/orders/:id/open', requireAuth, requireActiveShift, route(async (req, res) => {
  const id = parseId(req.params.id);
  await transaction(async (connection) => {
    await lockActiveShift(req.user.id, req.shift.id, connection);
    const [order] = await rows('SELECT * FROM orders WHERE id = ? FOR UPDATE', [id], connection);
    if (!order) throw new HttpError(404, 'Order not found.');
    assertOrderAccess(order, req.user);
    if (!isOpenStatus(order.status)) throw new HttpError(409, 'This order is already closed.');
    if (order.locked_by && new Date(dateIso(order.lock_expires_at)).getTime() > Date.now() &&
        number(order.locked_by) !== req.user.id) {
      throw new HttpError(409, 'This order is open on another screen.');
    }
    await updateLock(id, req.user.id, connection);
    await logActivity(id, req.user.id, 'order_opened', null, connection);
  });
  emitOrderEvent('order:locked');
  res.json(await getOrder(id));
}));

app.post('/api/orders/:id/heartbeat', requireAuth, route(async (req, res) => {
  const id = parseId(req.params.id);
  await transaction(async (connection) => {
    const [order] = await rows('SELECT * FROM orders WHERE id = ? FOR UPDATE', [id], connection);
    if (!order) throw new HttpError(404, 'Order not found.');
    assertOrderLock(order, req.user);
    await updateLock(id, req.user.id, connection);
  });
  res.status(204).end();
}));

app.post('/api/orders/:id/release', requireAuth, route(async (req, res) => {
  const id = parseId(req.params.id);
  const result = await rows(
    'UPDATE orders SET locked_by = NULL, locked_at = NULL, lock_expires_at = NULL WHERE id = ? AND locked_by = ?',
    [id, req.user.id],
  );
  if (result.affectedRows) {
    await logActivity(id, req.user.id, 'order_released');
    emitOrderEvent('order:unlocked');
  }
  res.status(204).end();
}));

app.post('/api/orders/:id/save', requireAuth, requireActiveShift, route(async (req, res) => {
  const id = parseId(req.params.id);
  const details = req.body ?? {};
  if (!['dine_in', 'takeaway', 'delivery'].includes(details.order_type)) {
    throw new HttpError(400, 'Choose a valid order type.');
  }
  const items = details.items;
  if (!Array.isArray(items)) throw new HttpError(400, 'items must be an array.');
  const normalized = items.map((item) => ({
    menu_item_id: parseId(item?.menu_item_id, 'menu item id'),
    quantity: Number(item?.quantity),
    is_meal: item?.is_meal ?? false,
    remarks: item?.remarks ?? '',
  }));
  if (normalized.some((item) =>
    !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 65535
  )) {
    throw new HttpError(400, 'Quantities must be whole numbers of at least 1.');
  }
  if (normalized.some((item) =>
    typeof item.is_meal !== 'boolean' ||
    typeof item.remarks !== 'string' ||
    item.remarks.length > 500
  )) {
    throw new HttpError(400, 'Each item needs a valid meal selection and remarks of at most 500 characters.');
  }
  const orderDetails = {
    order_type: details.order_type,
    customer_name: String(details.customer_name ?? '').trim().slice(0, 100),
    customer_phone: String(details.customer_phone ?? '').trim().slice(0, 30),
    delivery_address: String(details.delivery_address ?? '').trim().slice(0, 500),
    table_no: String(details.table_no ?? '').trim().slice(0, 20),
    notes: String(details.notes ?? '').trim().slice(0, 500),
    discount_type: details.discount_type ?? 'amount',
    discount_value: Number(details.discount_value ?? 0),
  };
  if (!['amount', 'percentage'].includes(orderDetails.discount_type)) {
    throw new HttpError(400, 'Choose a valid discount type.');
  }
  if (
    !Number.isFinite(orderDetails.discount_value) ||
    orderDetails.discount_value < 0 ||
    (orderDetails.discount_type === 'percentage' && orderDetails.discount_value > 100)
  ) {
    throw new HttpError(400, 'Enter a valid discount value.');
  }
  if (orderDetails.order_type === 'dine_in' && !orderDetails.table_no) {
    throw new HttpError(400, 'Enter a table number for dine-in orders.');
  }
  if (orderDetails.order_type === 'takeaway' && !orderDetails.customer_name) {
    throw new HttpError(400, 'Enter the customer name for takeaway orders.');
  }
  if (
    orderDetails.order_type === 'delivery' &&
    (!orderDetails.customer_name || !orderDetails.customer_phone || !orderDetails.delivery_address)
  ) {
    throw new HttpError(400, 'Delivery orders need a name, phone number and address.');
  }

  let newRoundId = null;
  await transaction(async (connection) => {
    await lockActiveShift(req.user.id, req.shift.id, connection);
    const [order] = await rows('SELECT * FROM orders WHERE id = ? FOR UPDATE', [id], connection);
    if (!order) throw new HttpError(404, 'Order not found.');
    assertOrderAccess(order, req.user);
    assertOrderLock(order, req.user);
    const [existingRounds] = await rows(
      'SELECT COUNT(*) AS total FROM order_rounds WHERE order_id = ?',
      [id],
      connection,
    );
    if (
      normalized.length === 0 &&
      number(existingRounds.total) === 0 &&
      !orderDetails.table_no &&
      !orderDetails.customer_name
    ) {
      throw new HttpError(400, 'Add an item or customer details before saving.');
    }
    await rows(
      `UPDATE orders SET order_type = ?, customer_name = ?, customer_phone = ?,
             delivery_address = ?, table_no = ?, notes = ?, discount_type = ?, discount_value = ?
        WHERE id = ?`,
      [
        orderDetails.order_type,
        orderDetails.customer_name,
        orderDetails.customer_phone,
        orderDetails.delivery_address,
        orderDetails.table_no,
        orderDetails.notes,
        orderDetails.discount_type,
        orderDetails.discount_value,
        id,
      ],
      connection,
    );
    if (orderDetails.customer_phone && orderDetails.customer_name) {
      await rows(
        `INSERT INTO customer_master (contact_number, full_name, address)
         VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE
           full_name = VALUES(full_name),
           address = COALESCE(VALUES(address), address)`,
        [
          orderDetails.customer_phone,
          orderDetails.customer_name,
          orderDetails.delivery_address || null,
        ],
        connection,
      );
    }

    if (normalized.length) {
      const menuIds = normalized.map((item) => item.menu_item_id);
      const menuRows = await rows(
        `SELECT mi.id, mi.name, mi.price, mi.meal_available, mi.meal_price,
               (meal.menu_item_id IS NOT NULL) AS has_meal_config,
                mi.prep_time_minutes, mi.is_available
           FROM menu_items mi
           JOIN categories c ON c.id = mi.category_id AND c.is_active = 1
          LEFT JOIN menu_item_meals meal ON meal.menu_item_id = mi.id
          WHERE mi.is_active = 1 AND mi.id IN (${menuIds.map(() => '?').join(',')})`,
        menuIds,
        connection,
      );
      const menuById = new Map(menuRows.map((menu) => [number(menu.id), menu]));
      if (menuById.size !== new Set(menuIds).size) throw new HttpError(400, 'An item on this order no longer exists.');
      for (const item of normalized) {
        const menuItem = menuById.get(item.menu_item_id);
        if (!menuItem.is_available) {
          throw new HttpError(409, `${menuItem.name} is sold out.`);
        }
        if (item.is_meal && !menuItem.meal_available) {
          throw new HttpError(400, `${menuItem.name} cannot be made a meal.`);
        }
        if (item.is_meal && !menuItem.has_meal_config) {
          throw new HttpError(409, `Configure the meal drink and fries for ${menuItem.name} before selling it as a meal.`);
        }
      }
      const minutes = Math.max(...normalized.map((item) => number(menuById.get(item.menu_item_id).prep_time_minutes)));
      const [roundCount] = await rows(
        'SELECT COALESCE(MAX(round_no), 0) AS total FROM order_rounds WHERE order_id = ?',
        [id],
        connection,
      );
      const roundNo = number(roundCount.total) + 1;
      const readyOffset = Math.max(0, minutes);
      const roundResult = await rows(
        `INSERT INTO order_rounds
           (order_id, round_no, status, estimated_minutes, estimated_ready_at, created_by)
         VALUES (?, ?, 'preparing', ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL ${readyOffset} MINUTE), ?)`,
        [id, roundNo, minutes, req.user.id],
        connection,
      );
      newRoundId = number(roundResult.insertId);
      for (const item of normalized) {
        const menu = menuById.get(item.menu_item_id);
        await rows(
          `INSERT INTO order_items
             (order_id, round_id, menu_item_id, item_name, unit_price, prep_time_minutes,
              quantity, is_meal, remarks)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            newRoundId,
            item.menu_item_id,
            menu.name,
            number(menu.price) + (item.is_meal ? number(menu.meal_price) : 0),
            menu.prep_time_minutes,
            item.quantity,
            item.is_meal ? 1 : 0,
            item.remarks.trim(),
          ],
          connection,
        );
      }
      await logActivity(id, req.user.id, 'round_saved', {
        round_no: roundNo,
        items: normalized.map((item) => ({
          name: menuById.get(item.menu_item_id).name,
          qty: item.quantity,
          is_meal: item.is_meal,
          remarks: item.remarks.trim(),
        })),
        estimated_minutes: minutes,
      }, connection);
    } else {
      await logActivity(id, req.user.id, 'draft_saved', null, connection);
    }

    const [totals] = await rows(
      `SELECT COALESCE(SUM(line_total), 0) AS subtotal
         FROM order_items WHERE order_id = ? AND voided_at IS NULL`,
      [id],
      connection,
    );
    const [taxConfig] = await rows(
      "SELECT value FROM app_config WHERE config_key = 'setting.tax_percent'",
      [],
      connection,
    );
    const subtotal = number(totals.subtotal);
    const discount = discountAmount(subtotal, orderDetails.discount_type, orderDetails.discount_value);
    const deliveryFee = number(order.delivery_fee);
    const taxPercent = Number(taxConfig?.value ?? 0);
    if (!Number.isFinite(taxPercent) || taxPercent < 0) throw new Error('Invalid setting.tax_percent in app_config.');
    const taxable = Math.max(0, subtotal - discount);
    const tax = Math.round(taxable * taxPercent) / 100;
    const total = Math.round((taxable + tax + deliveryFee) * 100) / 100;
    await rows(
      `UPDATE orders SET status = ?, subtotal = ?, discount = ?, tax = ?, total = ?,
             locked_by = NULL, locked_at = NULL, lock_expires_at = NULL
        WHERE id = ?`,
      [newRoundId ? 'in_progress' : order.status, subtotal, discount, tax, total, id],
      connection,
    );
  });

  const order = await getOrder(id);
  emitOrderEvent('order:updated');
  emitOrderEvent('order:unlocked');
  const round = newRoundId ? order.rounds.find((entry) => entry.id === newRoundId) ?? null : null;
  res.json({ order, round });
}));

app.delete('/api/orders/:id/items/:itemId', requireAuth, requireActiveShift, route(async (req, res) => {
  const orderId = parseId(req.params.id, 'order id');
  const itemId = parseId(req.params.itemId, 'order item id');
  await transaction(async (connection) => {
    await lockActiveShift(req.user.id, req.shift.id, connection);
    const [order] = await rows('SELECT * FROM orders WHERE id = ? FOR UPDATE', [orderId], connection);
    if (!order) throw new HttpError(404, 'Order not found.');
    assertOrderAccess(order, req.user);
    assertOrderLock(order, req.user);
    if (!isOpenStatus(order.status)) throw new HttpError(409, 'This order is already closed.');
    const [item] = await rows(
      `SELECT oi.id, oi.round_id, oi.item_name, oi.quantity, oi.line_total, oi.served_at,
              r.round_no, r.status AS round_status
         FROM order_items oi
         JOIN order_rounds r ON r.id = oi.round_id
        WHERE oi.id = ? AND oi.order_id = ? AND oi.voided_at IS NULL
        FOR UPDATE`,
      [itemId, orderId],
      connection,
    );
    if (!item) throw new HttpError(404, 'Saved order item not found.');
    if (item.round_status === 'served' || item.served_at !== null) {
      throw new HttpError(409, 'Served items cannot be removed.');
    }
    await rows(
      'UPDATE order_items SET voided_at = UTC_TIMESTAMP() WHERE id = ? AND order_id = ?',
      [itemId, orderId],
      connection,
    );
    const [remainingRound] = await rows(
      `SELECT COALESCE(MAX(prep_time_minutes), 0) AS estimated_minutes
         FROM order_items WHERE round_id = ? AND voided_at IS NULL`,
      [item.round_id],
      connection,
    );
    const estimatedMinutes = number(remainingRound.estimated_minutes);
    await rows(
      `UPDATE order_rounds
          SET estimated_minutes = ?,
              estimated_ready_at = DATE_ADD(created_at, INTERVAL ? MINUTE)
        WHERE id = ?`,
      [estimatedMinutes, estimatedMinutes, item.round_id],
      connection,
    );
    const [subtotalResult] = await rows(
      `SELECT COALESCE(SUM(line_total), 0) AS subtotal
         FROM order_items WHERE order_id = ? AND voided_at IS NULL`,
      [orderId],
      connection,
    );
    const [taxConfig] = await rows(
      "SELECT value FROM app_config WHERE config_key = 'setting.tax_percent'",
      [],
      connection,
    );
    const subtotal = number(subtotalResult.subtotal);
    const discount = discountAmount(subtotal, order.discount_type ?? 'amount', order.discount_value ?? order.discount);
    const deliveryFee = number(order.delivery_fee);
    const taxPercent = Number(taxConfig?.value ?? 0);
    if (!Number.isFinite(taxPercent) || taxPercent < 0) {
      throw new Error('Invalid setting.tax_percent in app_config.');
    }
    const taxable = Math.max(0, subtotal - discount);
    const tax = Math.round(taxable * taxPercent) / 100;
    const total = Math.round((taxable + tax + deliveryFee) * 100) / 100;
    await rows(
      `UPDATE orders SET subtotal = ?, discount = ?, tax = ?, total = ?, updated_at = UTC_TIMESTAMP()
        WHERE id = ?`,
      [subtotal, discount, tax, total, orderId],
      connection,
    );
    await logActivity(orderId, req.user.id, 'order_item_removed', {
      item_name: item.item_name,
      quantity: number(item.quantity),
      round_no: number(item.round_no),
      line_total: number(item.line_total),
    }, connection);
  });
  emitOrderEvent('order:updated');
  res.json(await getOrder(orderId));
}));

app.post('/api/orders/:id/checkout', requireAuth, requireActiveShift, route(async (req, res) => {
  const id = parseId(req.params.id);
  const payments = req.body?.payments;
  if (!Array.isArray(payments) || payments.length === 0) throw new HttpError(400, 'Add a payment.');
  const normalized = payments.map((payment) => ({
    method: payment?.method,
    amount: Number(payment?.amount),
    reference: typeof payment?.reference === 'string' ? payment.reference.trim().slice(0, 100) : null,
  }));
  if (normalized.some((payment) =>
    !['cash', 'card', 'online', 'other'].includes(payment.method) ||
    !Number.isFinite(payment.amount) ||
    payment.amount <= 0
  )) throw new HttpError(400, 'Enter valid payment methods and amounts.');

  await transaction(async (connection) => {
    await lockActiveShift(req.user.id, req.shift.id, connection);
    const [order] = await rows('SELECT * FROM orders WHERE id = ? FOR UPDATE', [id], connection);
    if (!order) throw new HttpError(404, 'Order not found.');
    assertOrderAccess(order, req.user);
    assertOrderLock(order, req.user);
    const [itemCount] = await rows(
      'SELECT COUNT(*) AS total FROM order_items WHERE order_id = ? AND voided_at IS NULL',
      [id],
      connection,
    );
    if (number(itemCount.total) === 0) throw new HttpError(400, 'Save at least one item before checkout.');
    const paidCents = normalized.reduce((sum, payment) => sum + Math.round(payment.amount * 100), 0);
    const totalCents = Math.round(number(order.total) * 100);
    if (paidCents !== totalCents) throw new HttpError(400, 'The payment must equal the order total.');
    for (const payment of normalized) {
      await rows(
        'INSERT INTO payments (order_id, method, amount, reference, received_by) VALUES (?, ?, ?, ?, ?)',
        [id, payment.method, payment.amount, payment.reference, req.user.id],
        connection,
      );
    }
    await rows(
      `UPDATE orders SET status = 'checked_out', checked_out_by = ?, checked_out_at = UTC_TIMESTAMP(),
             checkout_shift_id = ?,
             locked_by = NULL, locked_at = NULL, lock_expires_at = NULL
        WHERE id = ?`,
      [req.user.id, req.shift.id, id],
      connection,
    );
    await logActivity(id, req.user.id, 'checkout', {
      method: normalized.map((payment) => payment.method).join(', '),
      amount: number(order.total),
    }, connection);
  });
  emitOrderEvent('order:updated');
  emitOrderEvent('order:unlocked');
  res.json(await getOrder(id));
}));

app.post('/api/orders/:id/cancel', requireAuth, requireActiveShift, route(async (req, res) => {
  const id = parseId(req.params.id);
  const cancellationReason = req.user.role === 'admin'
    ? null
    : typeof req.body?.reason === 'string'
      ? req.body.reason.trim()
      : '';
  if (req.user.role !== 'admin' && !cancellationReason) {
    throw new HttpError(400, 'Enter a reason for cancelling this order.');
  }
  if (cancellationReason && cancellationReason.length > 500) {
    throw new HttpError(400, 'Cancellation reason must be at most 500 characters.');
  }
  await transaction(async (connection) => {
    await lockActiveShift(req.user.id, req.shift.id, connection);
    const [order] = await rows('SELECT * FROM orders WHERE id = ? FOR UPDATE', [id], connection);
    if (!order) throw new HttpError(404, 'Order not found.');
    assertOrderAccess(order, req.user);
    if (!isOpenStatus(order.status)) throw new HttpError(409, 'This order is already closed.');
    if (hasActiveLock(order) && number(order.locked_by) !== req.user.id) {
      throw new HttpError(409, 'This order is open on another screen.');
    }
    await rows(
      `UPDATE orders SET status = 'cancelled', cancelled_by = ?, cancellation_reason = ?,
             cancelled_at = UTC_TIMESTAMP(),
             locked_by = NULL, locked_at = NULL, lock_expires_at = NULL
        WHERE id = ?`,
      [req.user.id, cancellationReason || null, id],
      connection,
    );
    await logActivity(
      id,
      req.user.id,
      'order_cancelled',
      cancellationReason ? { reason: cancellationReason } : null,
      connection,
    );
  });
  emitOrderEvent('order:updated');
  emitOrderEvent('order:unlocked');
  res.json(await getOrder(id));
}));

app.post('/api/orders/:id/serve', requireAuth, requireFeature('kitchen'), route(async (req, res) => {
  const id = parseId(req.params.id);
  await transaction(async (connection) => {
    const [order] = await rows('SELECT id FROM orders WHERE id = ? FOR UPDATE', [id], connection);
    if (!order) throw new HttpError(404, 'Order not found.');
    const activeRounds = await rows(
      `SELECT id, round_no, estimated_ready_at FROM order_rounds
        WHERE order_id = ? AND status = 'preparing'
          AND EXISTS (
            SELECT 1 FROM order_items
             WHERE order_items.round_id = order_rounds.id
               AND order_items.voided_at IS NULL
               AND order_items.served_at IS NULL
          )`,
      [id],
      connection,
    );
    if (!activeRounds.length) throw new HttpError(409, 'This order has no rounds being prepared.');
    const now = Date.now();
    const overdue = activeRounds
      .map((round) => ({
        round_no: number(round.round_no),
        overdue_minutes: Math.floor((now - new Date(dateIso(round.estimated_ready_at)).getTime()) / 60_000),
      }))
      .filter((round) => round.overdue_minutes > 5);
    const servedItems = await rows(
      `SELECT oi.id, oi.menu_item_id, oi.quantity, oi.is_meal
         FROM order_items oi
         JOIN order_rounds r ON r.id = oi.round_id
        WHERE r.order_id = ? AND r.status = 'preparing'
          AND oi.voided_at IS NULL AND oi.served_at IS NULL
        FOR UPDATE`,
      [id],
      connection,
    );
    for (const item of servedItems) await recordInventoryConsumption(item, connection);
    await rows(
      `UPDATE order_items
          JOIN order_rounds ON order_rounds.id = order_items.round_id
           SET order_items.served_at = UTC_TIMESTAMP()
         WHERE order_rounds.order_id = ? AND order_rounds.status = 'preparing'
           AND order_items.voided_at IS NULL AND order_items.served_at IS NULL`,
      [id],
      connection,
    );
    await rows(
      `UPDATE order_rounds SET status = 'served', ready_at = UTC_TIMESTAMP()
        WHERE order_id = ? AND status = 'preparing'
          AND EXISTS (
            SELECT 1 FROM order_items
             WHERE order_items.round_id = order_rounds.id
               AND order_items.voided_at IS NULL
          )`,
      [id],
      connection,
    );
    await rows('UPDATE orders SET updated_at = UTC_TIMESTAMP() WHERE id = ?', [id], connection);
    await logActivity(id, req.user.id, 'round_served', {
      round_nos: activeRounds.map((round) => number(round.round_no)),
    }, connection);
    if (overdue.length) await logActivity(id, req.user.id, 'kitchen_overdue', { rounds: overdue }, connection);
  });
  await emitInventoryLowStock();
  emitOrderEvent('order:updated');
  res.json(await getOrder(id));
}));

app.post('/api/orders/:id/items/:itemId/serve', requireAuth, requireFeature('kitchen'), route(async (req, res) => {
  const id = parseId(req.params.id);
  const itemId = parseId(req.params.itemId, 'item id');
  await transaction(async (connection) => {
    const [order] = await rows('SELECT id FROM orders WHERE id = ? FOR UPDATE', [id], connection);
    if (!order) throw new HttpError(404, 'Order not found.');
    const [item] = await rows(
      `SELECT oi.id, oi.menu_item_id, oi.quantity, oi.is_meal, oi.item_name, oi.served_at, r.id AS round_id, r.round_no,
              r.status AS round_status, r.estimated_ready_at
         FROM order_items oi
         JOIN order_rounds r ON r.id = oi.round_id
        WHERE oi.id = ? AND oi.order_id = ? AND oi.voided_at IS NULL
        FOR UPDATE`,
      [itemId, id],
      connection,
    );
    if (!item) throw new HttpError(404, 'Order item not found.');
    if (item.round_status !== 'preparing' || item.served_at !== null) {
      throw new HttpError(409, 'This item is no longer being prepared.');
    }

    await recordInventoryConsumption(item, connection);
    await rows(
      'UPDATE order_items SET served_at = UTC_TIMESTAMP() WHERE id = ?',
      [itemId],
      connection,
    );
    const [remaining] = await rows(
      `SELECT COUNT(*) AS total FROM order_items
        WHERE round_id = ? AND voided_at IS NULL AND served_at IS NULL`,
      [item.round_id],
      connection,
    );
    if (number(remaining.total) === 0) {
      await rows(
        `UPDATE order_rounds SET status = 'served', ready_at = UTC_TIMESTAMP()
          WHERE id = ? AND status = 'preparing'`,
        [item.round_id],
        connection,
      );
    }
    await rows('UPDATE orders SET updated_at = UTC_TIMESTAMP() WHERE id = ?', [id], connection);
    await logActivity(id, req.user.id, 'item_served', {
      round_no: number(item.round_no),
      item_name: item.item_name,
    }, connection);
    const overdueMinutes = Math.floor(
      (Date.now() - new Date(dateIso(item.estimated_ready_at)).getTime()) / 60_000,
    );
    if (overdueMinutes > 5) {
      await logActivity(id, req.user.id, 'kitchen_overdue', {
        rounds: [{ round_no: number(item.round_no), overdue_minutes: overdueMinutes }],
      }, connection);
    }
  });
  await emitInventoryLowStock();
  emitOrderEvent('order:updated');
  res.json(await getOrder(id));
}));

app.post('/api/orders/:id/force-unlock', requireAuth, requireAdmin, route(async (req, res) => {
  const id = parseId(req.params.id);
  await transaction(async (connection) => {
    const [order] = await rows(
      `SELECT o.id, u.name AS locked_by_name
         FROM orders o LEFT JOIN users u ON u.id = o.locked_by
        WHERE o.id = ? FOR UPDATE`,
      [id],
      connection,
    );
    if (!order) throw new HttpError(404, 'Order not found.');
    await rows(
      'UPDATE orders SET locked_by = NULL, locked_at = NULL, lock_expires_at = NULL WHERE id = ?',
      [id],
      connection,
    );
    await logActivity(id, req.user.id, 'force_unlock', { previous_holder: order.locked_by_name }, connection);
  });
  emitOrderEvent('order:unlocked');
  res.status(204).end();
}));

app.get('/api/orders/:id/activity', requireAuth, requireAdmin, route(async (req, res) => {
  const id = parseId(req.params.id);
  const result = await rows(
    `SELECT l.id, l.order_id, l.user_id, u.name AS user_name, l.action, l.details, l.created_at
       FROM activity_log l JOIN users u ON u.id = l.user_id
      WHERE l.order_id = ? ORDER BY l.created_at DESC`,
    [id],
  );
  res.json(result.map((entry) => ({
    id: number(entry.id),
    order_id: number(entry.order_id),
    user_id: number(entry.user_id),
    user_name: entry.user_name,
    action: entry.action,
    details: entry.details ? (typeof entry.details === 'string' ? JSON.parse(entry.details) : entry.details) : null,
    created_at: dateIso(entry.created_at),
  })));
}));

// Admin dashboard summaries
app.get('/api/reports/dashboard', requireAuth, requireAdmin, route(async (req, res) => {
  const range = req.query.range ?? 'today';
  if (!['today', '7d', '30d'].includes(range)) throw new HttpError(400, 'Invalid dashboard range.');
  await closeExpiredShifts();
  const now = new Date();
  const nowMilliseconds = now.getTime();
  const today = shiftBusinessDate(now);
  const days = range === 'today' ? 1 : range === '7d' ? 7 : 30;
  const fromDate = shiftDateByDays(today, -(days - 1));
  const from = shiftBusinessStart(fromDate).getTime();
  const previousFrom = shiftBusinessStart(shiftDateByDays(fromDate, -days)).getTime();
  const sqlDate = (milliseconds) => new Date(milliseconds).toISOString().slice(0, 19).replace('T', ' ');
  const paidRows = await rows(
    `SELECT o.id, o.order_type, o.total, o.checked_out_at, u.name AS staff_name
       FROM orders o JOIN users u ON u.id = o.created_by
      WHERE o.status = 'checked_out' AND o.checked_out_at >= ? AND o.checked_out_at <= ?`,
    [sqlDate(previousFrom), sqlDate(nowMilliseconds)],
  );
  const currentRows = paidRows.filter((order) => new Date(dateIso(order.checked_out_at)).getTime() >= from);
  const previousRows = paidRows.filter((order) => new Date(dateIso(order.checked_out_at)).getTime() < from);
  const totalsOf = (list) => {
    const sales = list.reduce((sum, order) => sum + number(order.total), 0);
    return { orders: list.length, sales, avg_order_value: list.length ? sales / list.length : 0 };
  };
  const byStaff = new Map();
  const byType = new Map();
  const byHour = new Map();
  for (const order of currentRows) {
    const staff = byStaff.get(order.staff_name) ?? { name: order.staff_name, orders: 0, sales: 0 };
    staff.orders += 1;
    staff.sales += number(order.total);
    byStaff.set(order.staff_name, staff);
    const type = byType.get(order.order_type) ?? { order_type: order.order_type, orders: 0, sales: 0 };
    type.orders += 1;
    type.sales += number(order.total);
    byType.set(order.order_type, type);
    const hour = zonedDateParts(new Date(dateIso(order.checked_out_at))).hour;
    const item = byHour.get(hour) ?? { hour, orders: 0, sales: 0 };
    item.orders += 1;
    item.sales += number(order.total);
    byHour.set(hour, item);
  }
  const currentIds = currentRows.map((order) => order.id);
  const paymentMethods = currentIds.length
    ? await rows(
      `SELECT method, SUM(amount) AS total FROM payments
        WHERE order_id IN (${currentIds.map(() => '?').join(',')}) GROUP BY method ORDER BY method`,
      currentIds,
    )
    : [];
  const topItems = currentIds.length
    ? await rows(
      `SELECT oi.item_name, SUM(oi.quantity) AS qty, SUM(oi.line_total) AS revenue
         FROM order_items oi JOIN orders o ON o.id = oi.order_id
        WHERE oi.order_id IN (${currentIds.map(() => '?').join(',')}) AND oi.voided_at IS NULL
        GROUP BY oi.item_name ORDER BY qty DESC LIMIT 8`,
      currentIds,
    )
    : [];
  const [openResult] = await rows(
    "SELECT COUNT(*) AS total FROM orders WHERE status IN ('draft', 'in_progress')",
  );
  const [cancelledResult] = await rows(
    `SELECT COUNT(*) AS total FROM orders
      WHERE status = 'cancelled' AND cancelled_at >= ? AND cancelled_at <= ?`,
    [sqlDate(from), sqlDate(nowMilliseconds)],
  );
  res.json({
    totals: totalsOf(currentRows),
    previous: totalsOf(previousRows),
    open_orders: number(openResult.total),
    cancelled_orders: number(cancelledResult.total),
    by_staff: [...byStaff.values()].sort((a, b) => b.sales - a.sales),
    top_items: topItems.map((item) => ({
      item_name: item.item_name,
      qty: number(item.qty),
      revenue: number(item.revenue),
    })),
    payment_methods: paymentMethods.map((payment) => ({
      method: payment.method,
      total: number(payment.total),
    })),
    by_type: [...byType.values()],
    by_hour: [...byHour.values()].sort((a, b) => a.hour - b.hour),
  });
}));

io.use(async (socket, next) => {
  try {
    const cookieHeader = socket.request.headers.cookie ?? '';
    const tokenPart = cookieHeader.split(';').map((part) => part.trim()).find((part) => part.startsWith('pos_session='));
    const token = tokenPart ? tokenPart.slice('pos_session='.length) : null;
    const user = await sessionForToken(token);
    if (!user) return next(new Error('Unauthorized'));
    socket.data.user = user;
    next();
  } catch (error) {
    next(error);
  }
});

io.on('connection', (socket) => {
  socket.join(`user:${socket.data.user.id}`);
  if (socket.data.user.role === 'admin' || socket.data.user.inventory_notifications) {
    lowStockNotification()
      .then((notification) => {
        if (notification) socket.emit('inventory:low-stock', notification);
      })
      .catch((error) => console.error('Could not load inventory alerts for connected user:', error.message));
  }
});

app.use((_req, _res, next) => next(new HttpError(404, 'Not found.')));
app.use((error, req, res, _next) => {
  if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({ message: 'Image exceeds the upload size limit.' });
  }
  const status = Number.isInteger(error.status)
    ? error.status
    : error.code === 'ER_DUP_ENTRY' ? 409 : 500;
  const message = error.code === 'ER_DUP_ENTRY' ? 'A record with that value already exists.' : error.message;
  if (status >= 500) console.error('API error:', error.message);
  res.status(status).json({
    message: status >= 500 ? 'The server could not complete the request.' : message,
    ...(error.code ? { code: error.code } : {}),
  });
});

async function start() {
  await rows('SELECT 1');
  await rows('SELECT config_key FROM app_config LIMIT 1');
  await rows('SELECT id FROM user_sessions LIMIT 0');
  await rows('SELECT id FROM inventory_purchases LIMIT 0');
  await rows('SELECT id FROM inventory_items LIMIT 0');
  await rows('SELECT id FROM vendors LIMIT 0');
  await rows('SELECT default_vendor_id FROM inventory_items LIMIT 0');
  await rows('SELECT vendor_id FROM inventory_purchases LIMIT 0');
  await rows('SELECT inventory_item_id FROM inventory_recipes LIMIT 0');
  await rows('SELECT inventory_item_id FROM inventory_consumptions LIMIT 0');
  await rows('SELECT inventory_notifications FROM users LIMIT 0');
  await rows('SELECT menu_item_id FROM production_plan LIMIT 0');
  await rows('SELECT id FROM mst_shifts LIMIT 0');
  await rows('SELECT created_shift_id, checkout_shift_id FROM orders LIMIT 0');
  await closeExpiredShifts();
  shiftSweepTimer = setInterval(() => {
    closeExpiredShifts().catch((error) => console.error('Could not auto-end expired shifts:', error.message));
  }, 60_000);
  shiftSweepTimer.unref();
  server.listen(API_PORT, API_HOST, () => {
    console.log(`HAWT POS API listening on http://${API_HOST}:${API_PORT} (MySQL ${process.env.DB_NAME})`);
  });
}

start().catch(async (error) => {
  console.error('Could not start HAWT POS API:', error.message);
  await pool.end();
  process.exitCode = 1;
});

let shutdownStarted = false;
function shutdown(signal) {
  if (shutdownStarted) return;
  shutdownStarted = true;
  console.log(`Received ${signal}; shutting down HAWT POS API.`);
  if (shiftSweepTimer) clearInterval(shiftSweepTimer);

  const timeout = setTimeout(() => {
    console.error('API shutdown timed out.');
    process.exit(1);
  }, 15_000);

  io.close(async () => {
    try {
      await pool.end();
      clearTimeout(timeout);
      process.exit(0);
    } catch (error) {
      console.error('Could not close the database pool:', error.message);
      process.exit(1);
    }
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
