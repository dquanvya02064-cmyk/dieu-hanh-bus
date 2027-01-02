require('dotenv').config();

const dns = require('dns');
dns.setServers(['8.8.8.8', '8.8.4.4']);

const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');
const QRCode = require('qrcode');
const { ADMIN_PERMISSIONS, canAccessAdminRequest, canAccessXn, canGrantAdminPermissions, canManageAccountScope, canUpdateAdminPermissions, createAdminToken, expandAdminPermissions, getAllowedXns, hasAdminPermission, hashPassword, normalizeAllowedXns, verifyAdminToken, verifyPassword, verifyRootPin } = require('./security');
const { deleteRouteData } = require('./route-data');
const { attachRosterSlotsToVehicles } = require('./fleet-roster');
const { getScheduleRouteReadiness, validateScheduleRawData } = require('./schedule-validation');
const { collectActiveNotices, validateNoticeRoute, validateNoticeWindow } = require('./service-alerts');

const app = express();
const PORT = process.env.PORT || 3000;
const publicDir = path.join(__dirname, 'public');

const MONGO_URI = process.env.MONGO_URI;
const AUTH_TOKEN_SECRET = process.env.AUTH_TOKEN_SECRET || '';
if (!MONGO_URI) throw new Error('MONGO_URI must be configured in the environment.');

const allowedOrigins = new Set((process.env.ALLOWED_ORIGINS || 'https://dieu-hanh-bus.onrender.com,http://localhost:3000')
  .split(',').map(origin => origin.trim()).filter(Boolean));
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.has(origin)) return callback(null, true);
    return callback(new Error('Origin not allowed.'));
  },
  allowedHeaders: ['Content-Type', 'Authorization'],
  methods: ['GET', 'POST', 'OPTIONS']
}));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

app.get('/index-legacy.html', (req, res) => res.redirect(301, '/'));
app.get('/admin-legacy.html', (req, res) => res.redirect(301, '/admin.html'));
app.use(express.static(publicDir));

app.get('/api/share-qr', async (req, res) => {
  const sharedUrl = String(req.query.url || '');
  if (!sharedUrl || sharedUrl.length > 2048) {
    return res.status(400).send('URL chia sẻ không hợp lệ.');
  }
  let target;
  try {
    target = new URL(sharedUrl);
  } catch {
    return res.status(400).send('URL chia sẻ không hợp lệ.');
  }
  const protocol = String(req.get('x-forwarded-proto') || req.protocol).split(',')[0].trim();
  const requestOrigin = `${protocol}://${req.get('host')}`;
  if (target.origin !== requestOrigin || target.pathname !== '/' || target.hash) {
    return res.status(400).send('QR chỉ hỗ trợ liên kết lịch tuyến trên trang tra cứu này.');
  }
  const shareRoute = target.searchParams.get('shareRoute') || '';
  const shareDate = target.searchParams.get('shareDate') || '';
  const shareDay = target.searchParams.get('shareDay') || '';
  if (
    target.searchParams.get('shared') !== '1' ||
    !shareRoute || shareRoute.length > 200 ||
    !shareDate || shareDate.length > 100 ||
    !['T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'CN'].includes(shareDay)
  ) {
    return res.status(400).send('Thiếu thông tin tuyến, ngày áp dụng hoặc thứ.');
  }
  try {
    const svg = await QRCode.toString(target.href, {
      type: 'svg',
      errorCorrectionLevel: 'Q',
      margin: 2,
      width: 240
    });
    res.set('Cache-Control', 'private, max-age=60');
    res.type('image/svg+xml').send(svg);
  } catch (err) {
    console.error('[share QR error]', err);
    res.status(500).send('Không thể tạo mã QR cho liên kết này.');
  }
});

// --- BỘ NHỚ TẠM TRONG RAM & KHÓA CHỐNG XUNG ĐỘT HÀNG CỜ (SINGLE-FLIGHT PROMISE) ---
let cachedData = null;
let activeFetchPromise = null; // Giúp các API gọi cùng lúc dùng chung 1 lần query DB

function clearCache() {
  cachedData = null;
  activeFetchPromise = null;
}

// HELPER: Lấy ngày ISO YYYY-MM-DD chuẩn múi giờ Việt Nam (UTC+7)
function getVietnamTodayISO() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' });
}

// HELPER: Lấy chuỗi thời gian hiển thị tiếng Việt múi giờ Việt Nam
// HELPER: Chuẩn hóa mọi định dạng ngày (DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY) về YYYY-MM-DD
function parseDateToISO(dateStr) {
  if (!dateStr) return getVietnamTodayISO();
  let s = String(dateStr).trim();
  const parts = s.split(/[\/\-\.]/);
  if (parts.length === 3) {
    if (parts[0].length <= 2 && parts[2].length >= 2) {
      let d = parts[0].padStart(2, '0');
      let m = parts[1].padStart(2, '0');
      let y = parts[2].length === 2 ? '20' + parts[2] : parts[2];
      return `${y}-${m}-${d}`;
    }
  }
  return s;
}

// MONGOOSE SCHEMAS & MODELS
const busDataSchema = new mongoose.Schema({
  key: { type: String, default: 'main_data' },
  data: Object
});
const BusModel = mongoose.model('BusData', busDataSchema);


// --- MIDDLEWARE BẢO MẬT & XÁC THỰC QUẢN TRỊ ---

function getUserScopedXns(user) {
  if (!user || user.username === 'quan' || user.role === 'master') {
    const rawArr = Array.isArray(user?.allowedXns) ? user.allowedXns.map(x => String(x || '').trim()).filter(Boolean) : [];
    return user?.username === 'quan' ? [] : rawArr;
  }
  return Array.isArray(user.allowedXns) ? user.allowedXns.map(x => String(x || '').trim()).filter(Boolean) : [];
}

function isRequestWithinUserXns(req, user, raw) {
  const allowedXns = getUserScopedXns(user);
  if (allowedXns.length === 0) return { ok: true };
  if (req.method === 'GET') return { ok: true };

  const body = req.body || {};
  const tuyenMap = (raw && raw.tuyenList && typeof raw.tuyenList === 'object') ? raw.tuyenList : {};
  const isRouteAllowed = (ma) => {
    const key = String(ma || '').trim().toUpperCase();
    if (!key || key === 'DP') return true;
    const found = tuyenMap[key] || Object.values(tuyenMap).find(t => String(t.maTuyen || '').trim().toUpperCase() === key);
    if (!found || !found.xn) return true;
    return allowedXns.includes(String(found.xn).trim());
  };

  if (body.xn && !allowedXns.includes(String(body.xn).trim())) {
    return { ok: false, message: 'Tài khoản của bạn chỉ được thao tác trong đơn vị: ' + allowedXns.join(', ') };
  }
  if (body.donVi && !allowedXns.includes(String(body.donVi).trim())) {
    return { ok: false, message: 'Đơn vị [' + body.donVi + '] nằm ngoài phạm vi quản lý của bạn!' };
  }
  if ((body.maTuyen || body.tuyen) && !isRouteAllowed(body.maTuyen || body.tuyen)) {
    return { ok: false, message: 'Tuyến [' + (body.maTuyen || body.tuyen) + '] thuộc đơn vị khác, bạn không có quyền thao tác!' };
  }
  if (body.tenTab && Array.isArray(raw?.bieuDoList)) {
    const bd = raw.bieuDoList.find(b => b.tenTab === body.tenTab);
    if (bd) {
      if (bd.xn && !allowedXns.includes(String(bd.xn).trim())) {
        return { ok: false, message: 'Biểu đồ [' + body.tenTab + '] thuộc đơn vị khác!' };
      }
      if (bd.tuyen && !isRouteAllowed(bd.tuyen)) {
        return { ok: false, message: 'Biểu đồ [' + body.tenTab + '] thuộc tuyến của đơn vị khác!' };
      }
    }
  }
  const bksCheckList = []
    .concat(Array.isArray(body.bksList) ? body.bksList : [])
    .concat(Array.isArray(body.items) ? body.items.map(item => item && item.bks) : [])
    .concat(Array.isArray(body.danhSachXe) ? body.danhSachXe.map(x => x && x.bks) : [])
    .concat(body.bks ? [body.bks] : [])
    .concat(Array.isArray(body.cars) ? body.cars.map(c => c.bks) : []);
  if (bksCheckList.length > 0 && Array.isArray(raw?.xeList)) {
    const norm = b => String(b || '').replace(/[\s\-\.]/g, '').toUpperCase();
    const xesByBks = new Map();
    raw.xeList.forEach(x => {
      const k = norm(x.bks);
      if (!xesByBks.has(k)) xesByBks.set(k, []);
      xesByBks.get(k).push(x);
    });
    for (const b of bksCheckList) {
      const ex = xesByBks.get(norm(b));
      if (ex) {
        if (ex.donVi && !allowedXns.includes(String(ex.donVi).trim())) {
          return { ok: false, message: 'Xe [' + b + '] thuộc đơn vị [' + ex.donVi + '], ngoài phạm vi của bạn!' };
        }
        if (ex.maTuyen && !isRouteAllowed(ex.maTuyen)) {
          return { ok: false, message: 'Xe [' + b + '] đang thuộc tuyến [' + ex.maTuyen + '] của đơn vị khác!' };
        }
      }
    }
  }
  return { ok: true };
}

async function verifyAdmin(req, res, next) {
  try {
    if (Buffer.byteLength(AUTH_TOKEN_SECRET) < 32) {
      return res.status(503).json({ success: false, message: 'Hệ thống chưa cấu hình xác thực quản trị.' });
    }
    const token = (req.get('authorization') || '').match(/^Bearer\s+(.+)$/i)?.[1];
    const claims = verifyAdminToken(token, AUTH_TOKEN_SECRET);
    if (!claims) {
      return res.status(401).json({ success: false, message: 'Chưa xác thực danh tính quản trị viên!' });
    }
    const raw = await getRawData();
    const user = (raw.taiKhoanList || []).find(u => u.username === claims.username && u.status === 'active');
    if (!user) {
      return res.status(403).json({ success: false, message: 'Tài khoản không hợp lệ hoặc đã bị tạm khóa!' });
    }
    if ((user.tokenVersion || 0) !== claims.tokenVersion) {
      return res.status(401).json({ success: false, message: 'Phiên đăng nhập đã hết hiệu lực.' });
    }
    if (!canAccessAdminRequest(req.path, req.query, user, req.body || {})) {
      return res.status(403).json({ success: false, message: 'Tài khoản không có quyền thực hiện thao tác này.' });
    }
    const scopeCheck = isRequestWithinUserXns(req, user, raw);
    if (!scopeCheck.ok) {
      return res.status(403).json({ success: false, message: scopeCheck.message || 'Thao tác nằm ngoài phạm vi đơn vị của bạn.' });
    }
    req.adminUser = user;
    return next();
  } catch (err) {
    console.error('Lỗi xác thực quản trị:', err.message);
    return res.status(500).json({ success: false, message: 'Lỗi xác thực hệ thống.' });
  }
}

async function ensureBootstrapAdmin(raw) {
  if (!Array.isArray(raw.taiKhoanList)) raw.taiKhoanList = [];
  const username = process.env.BOOTSTRAP_ADMIN_USERNAME;
  const password = process.env.BOOTSTRAP_ADMIN_PASSWORD;
  if (raw.taiKhoanList.length || !username || !password) return false;
  if (password.length < 12) throw new Error('BOOTSTRAP_ADMIN_PASSWORD must contain at least 12 characters.');
  raw.taiKhoanList.push({
    username,
    password: await hashPassword(password),
    role: 'master',
    permissions: ['tuyen', 'xe', 'bieudo'],
    status: 'active'
  });
  await saveRawDataFast(raw);
  return true;
}

function parseTabDate(tabName) {
  if (!tabName) return { sortKey: "00000000", dateObj: new Date(0) };
  const matches = [...String(tabName).matchAll(/(\d{1,2})[\/\.](\d{1,2})[\/\.](\d{2,4})/g)];
  if (matches.length > 0) {
    let m = matches[matches.length - 1];
    let d = parseInt(m[1], 10);
    let mo = parseInt(m[2], 10);
    let y = parseInt(m[3], 10);
    if (y < 100) y += 2000;
    const dateObj = new Date(y, mo - 1, d);
    const sortKey = `${y}${String(mo).padStart(2,'0')}${String(d).padStart(2,'0')}`;
    return { sortKey, dateObj };
  }
  return { sortKey: "00000000", dateObj: new Date(0) };
}

// --- HÀM LÀM SẠCH, ĐỒNG BỘ DỮ LIỆU & TỰ ĐỘNG KÍCH HOẠT HẸN GIỜ (CRON ENGINE CORE) ---
async function cleanAndSyncData(data) {
  if (!data) return data;
  const hasHistoryLog = Object.prototype.hasOwnProperty.call(data, 'historyLog');
  if (hasHistoryLog) delete data.historyLog;
  if (!Array.isArray(data.xeList)) data.xeList = [];
  
function getTodayISO_VN() {
  const now = new Date(Date.now() + 7 * 60 * 60 * 1000);
  return now.toISOString().slice(0, 10);
}
function isRouteHiddenForPublic(tObj) {
  if (!tObj || !tObj.hiddenUntil) return false;
  const h = String(tObj.hiddenUntil).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(h)) return false;
  return h > getTodayISO_VN();
}

  if (!data.tuyenList) data.tuyenList = {};
  if (!Array.isArray(data.danhMucXeMau)) data.danhMucXeMau = [];

  const todayISO = getVietnamTodayISO();
  let isDataChanged = hasHistoryLog;

  // STEP A: Chuẩn hóa & lọc trùng theo cặp (BKS + Mã Tuyến)
  const uniqueXeMap = new Map();
  data.xeList.forEach(x => {
    if (x && x.bks) {
      const bksNorm = String(x.bks).trim().toUpperCase();
      const maTuyenNorm = String(x.maTuyen || 'DP').trim().toUpperCase() || 'DP';
      uniqueXeMap.set(`${bksNorm}|${maTuyenNorm}`, {
        ...x,
        bks: bksNorm,
        maTuyen: maTuyenNorm
      });
    }
  });
  data.xeList = Array.from(uniqueXeMap.values());

  // STEP B: Tự động chuyển dàn xe hẹn giờ khi đến ngày
  if (Array.isArray(data.scheduledFleetUpdates)) {
    data.scheduledFleetUpdates.forEach(update => {
      const targetDateISO = parseDateToISO(update.ngayApDung);
      if (update.status === 'pending' && targetDateISO <= todayISO) {
        const normMaTuyen = String(update.maTuyen).toUpperCase();
        const newCars = (update.danhSachXe || []).map(x => ({
          ...x,
          bks: String(x.bks || '').trim().toUpperCase(),
          maTuyen: normMaTuyen
        }));
        const newBksSet = new Set(newCars.map(x => x.bks));

        const otherCars = data.xeList.filter(x => String(x.maTuyen || '').trim().toUpperCase() !== normMaTuyen);
        const xeCuCuaTuyen = data.xeList.filter(x => String(x.maTuyen || '').trim().toUpperCase() === normMaTuyen);

        const finalXeList = [...otherCars, ...newCars];
        xeCuCuaTuyen.forEach(xeCu => {
          if (!newBksSet.has(xeCu.bks)) {
            finalXeList.push({ ...xeCu, maTuyen: 'DP', updatedAt: new Date() });
          }
        });

        data.xeList = finalXeList;
        update.status = 'applied';
        isDataChanged = true;

      }
    });
  }

  // STEP C: Tự động đổi thông tin Tuyến khi đến ngày
  if (Array.isArray(data.scheduledRouteUpdates)) {
    data.scheduledRouteUpdates.forEach(update => {
      const targetDateISO = parseDateToISO(update.ngayApDung);
      if (update.status === 'pending' && targetDateISO <= todayISO) {
        const normMaTuyen = String(update.maTuyen).toUpperCase();
        if (update.tuyenInfo) {
          data.tuyenList[normMaTuyen] = {
            ...(data.tuyenList[normMaTuyen] || {}),
            ...update.tuyenInfo
          };
        }
        update.status = 'applied';
        isDataChanged = true;

      }
    });
  }

  // STEP D: Đếm lại xe kế hoạch theo tuyến
  const realKhCounts = {};
  data.xeList.forEach(x => {
    let maT = String(x.maTuyen || '').trim().toUpperCase();
    if (maT) {
      realKhCounts[maT] = (realKhCounts[maT] || 0) + 1;
    }
  });

  // STEP E: Lấy số nốt tối đa từ biểu đồ
  const tuyenChartsMap = {};
  if (Array.isArray(data.bieuDoList)) {
    data.bieuDoList.forEach(item => {
      let tuyenStr = String(item.tuyen || item.tenTab || "").trim();
      let matchMa = tuyenStr.match(/^([A-Za-z0-9]+)/);
      if (matchMa) {
        let ma = matchMa[1].toUpperCase();
        if (!tuyenChartsMap[ma]) tuyenChartsMap[ma] = [];
        tuyenChartsMap[ma].push({
          ...item,
          dateInfo: parseTabDate(item.tenTab || item.bieuDo || "")
        });
      }
    });
  }

  // Xac dinh thu trong tuan theo gio Viet Nam (UTC+7): 0 = Chu Nhat -> 'CN', 1..6 = Thu 2..Thu 7 -> '2'..'7'
  const vnNow = new Date(Date.now() + 7 * 60 * 60 * 1000);
  const vnDow = vnNow.getUTCDay();
  const isVnSunday = vnDow === 0;
  const vnDayCode = vnDow === 0 ? 'CN' : String(vnDow + 1);

  const isSundayTab = (item) => {
    if (Array.isArray(item.ngayApDung) && item.ngayApDung.length > 0) {
      const codes = item.ngayApDung.map(d => String(d).trim().toUpperCase());
      const hasCn = codes.includes('CN') || codes.includes('8') || codes.includes('0');
      const hasWeekday = codes.some(c => ['2','3','4','5','6','7'].includes(c));
      if (hasCn && !hasWeekday) return true;
      if (hasWeekday && !hasCn) return false;
    }
    const rawName = String(item.tenTab || item.bieuDo || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
    return /(^|[^A-Z0-9])(CN|CHU\s*NHAT|T8|THU\s*8)([^A-Z0-9]|$)/.test(rawName);
  };

  const matchesTodayCode = (item) => {
    if (!Array.isArray(item.ngayApDung) || item.ngayApDung.length === 0) return null;
    const codes = item.ngayApDung.map(d => String(d).trim().toUpperCase());
    if (vnDayCode === 'CN') return codes.includes('CN') || codes.includes('8') || codes.includes('0');
    return codes.includes(vnDayCode);
  };

  const maxNotMap = {};
  for (let ma in tuyenChartsMap) {
    const charts = tuyenChartsMap[ma];
    charts.sort((a, b) => a.dateInfo.dateObj - b.dateInfo.dateObj);

    const exactDayCharts = charts.filter(c => matchesTodayCode(c) === true);
    const sundayCharts = charts.filter(isSundayTab);
    const weekdayCharts = charts.filter(c => !isSundayTab(c));

    let pool = charts;
    if (exactDayCharts.length > 0) {
      pool = exactDayCharts;
    } else if (isVnSunday && sundayCharts.length > 0) {
      pool = sundayCharts;
    } else if (!isVnSunday && weekdayCharts.length > 0) {
      pool = weekdayCharts;
    }

    const latestChart = pool[pool.length - 1];

    if (latestChart && Array.isArray(latestChart.rawData)) {
      let maxNot = 0;
      latestChart.rawData.forEach(row => {
        let val = parseInt(String(row[0] || '').trim(), 10);
        if (!isNaN(val) && val > maxNot) maxNot = val;
      });
      if (maxNot > 0) {
        maxNotMap[ma] = maxNot;
      }
    }
  }

  // STEP F: Cập nhật thông tin tuyến
  for (let k in data.tuyenList) {
    let tObj = data.tuyenList[k];
    let maT = (tObj.maTuyen || k).toUpperCase();

    let realKh = realKhCounts[maT] || 0;
    tObj.soXeKh = realKh; 
    tObj.soXe = realKh;

    let foundVd = maxNotMap[maT];
    if (foundVd && foundVd > 0) {
      tObj.soXeVd = foundVd;
    } else {
      tObj.soXeVd = tObj.soXeVd && tObj.soXeVd > 0 ? tObj.soXeVd : (realKh || 0);
    }
  }

  data._isDataChanged = isDataChanged;
  return data;
}

// CRON ENGINE CHẠY NGẦM MỖI 1 PHÚT
setInterval(async () => {
  try {
    await getRawData(false);
  } catch (err) {
    console.error("Lỗi thực thi Cron Engine ngầm:", err);
  }
}, 60000);

// KẾT NỐI MONGODB
mongoose.connect(MONGO_URI)
  .then(async () => {
    console.log('>>> Kết nối thành công MongoDB Atlas!');

    const doc = await BusModel.findOne({ key: 'main_data' }).lean();
    if (doc && doc.data) {
      const cleanedData = await cleanAndSyncData(doc.data);
      delete cleanedData._isDataChanged;
      _rosterMainDataCache.raw = null; await BusModel.findOneAndUpdate({ key: 'main_data' }, { key: 'main_data', data: cleanedData }, { upsert: true });
      cachedData = cleanedData;
      console.log('>>> Đã tự động làm sạch và đồng bộ dữ liệu thành công!');
    }
  })
  .catch(err => console.error('>>> Lỗi kết nối MongoDB:', err));

async function getRawData(forceRefresh = false) {
  // 1. Đã có cache trong RAM -> Trả về NGAY LẬP TỨC (<1ms)
  if (!forceRefresh && cachedData) {
    return cachedData;
  }

  // 2. Nếu đang có request khác fetch DB -> Dùng chung Promise (Chống gọi trùng)
  if (activeFetchPromise) {
    return activeFetchPromise;
  }

  activeFetchPromise = (async () => {
    try {
      // Dùng .lean() giúp Mongoose đọc JSON thuần cực nhanh
      const doc = await BusModel.findOne({ key: 'main_data' }).lean();
      if (doc && doc.data) {
        const cleaned = await cleanAndSyncData(doc.data);
        if (cleaned._isDataChanged) {
          delete cleaned._isDataChanged;
          BusModel.findOneAndUpdate({ key: 'main_data' }, { key: 'main_data', data: cleaned }, { upsert: true }).catch(() => {});
        } else {
          delete cleaned._isDataChanged;
        }
        cachedData = cleaned;
        return cachedData;
      }
    } catch (err) {
      console.error('Lỗi đọc db:', err);
    } finally {
      activeFetchPromise = null; // Giải phóng lock
    }
    
    const localPath = path.join(__dirname, 'bus_full_data.json');
    if (fs.existsSync(localPath)) {
      const fileData = JSON.parse(fs.readFileSync(localPath, 'utf8'));
      const cleaned = await cleanAndSyncData(fileData);
      delete cleaned._isDataChanged;
      cachedData = cleaned;
      return cachedData;
    }
    return { 
      tuyenList: {}, bieuDoList: [], xeList: [], taiKhoanList: [], 
      danhMucXeMau: [], thongBaoChay: "", scheduledFleetUpdates: [], 
      scheduledRouteUpdates: []
    };
  })();

  return activeFetchPromise;
}

let isMongoWriting = false;
let pendingMongoData = null;
let activeWritePromise = null;

function queueMongoPersist(data) {
  pendingMongoData = data;
  if (isMongoWriting) return activeWritePromise;

  isMongoWriting = true;
  activeWritePromise = (async () => {
    while (pendingMongoData) {
      const snapshot = pendingMongoData;
      pendingMongoData = null;
      try {
        _rosterMainDataCache.raw = null; await BusModel.updateOne({ key: 'main_data' },
          { $set: { key: 'main_data', data: snapshot } },
          { upsert: true }
        );
      } catch (err) {
        console.error('Lỗi đồng bộ MongoDB nền:', err.message);
      }
    }
    isMongoWriting = false;
    activeWritePromise = null;
  })();
  return activeWritePromise;
}

process.on('SIGTERM', async () => {
  if (activeWritePromise) await activeWritePromise;
  process.exit(0);
});

async function saveRawDataFast(data) {
  delete data._isDataChanged;
  delete data.historyLog;
  cachedData = data;
  queueMongoPersist(data);
}

async function saveRawData(data) {
  const cleaned = await cleanAndSyncData(data);
  delete cleaned._isDataChanged;
  cachedData = cleaned;
  await queueMongoPersist(cleaned);
}

// --- API HỆ THỐNG LỊCH HẸN ---
app.get('/api/admin/lay-danh-sach-lich', verifyAdmin, async (req, res) => {
  try {
    const raw = await getRawData();
    const pending = [];

    if (Array.isArray(raw.scheduledFleetUpdates)) {
      raw.scheduledFleetUpdates.forEach(item => {
        if (item.status === 'pending') {
          pending.push({
            id: item.id,
            source: 'fleet',
            type: 'TUYEN_DOI_XE',
            target: item.maTuyen === 'DP' ? 'Bến DP' : `Tuyến ${item.maTuyen}`,
            details: `Thay đổi toàn bộ dàn xe (${(item.danhSachXe || []).length} xe)`,
            targetTimeStr: item.ngayApDung,
            danhSachBks: (item.danhSachXe || []).map(x => String(x.bks || '').trim().toUpperCase()),
            createdBy: item.createdBy || 'Admin'
          });
        }
      });
    }

    if (Array.isArray(raw.scheduledRouteUpdates)) {
      raw.scheduledRouteUpdates.forEach(item => {
        if (item.status === 'pending') {
          pending.push({
            id: item.id,
            source: 'route',
            type: 'TUYEN_DOI_XE',
            target: `Tuyến ${item.maTuyen}`,
            details: `Thay đổi thông tin / Lộ trình / Đơn vị chủ quản (${item.tuyenInfo?.tenTuyen || ''})`,
            targetTimeStr: item.ngayApDung,
            createdBy: item.createdBy || 'Admin'
          });
        }
      });
    }

    if (Array.isArray(raw.thongBaoScheduleList)) {
      raw.thongBaoScheduleList.forEach(item => {
        pending.push({
          id: item.id,
          source: 'notification',
          type: 'THONG_BAO',
          target: 'Chạy chữ Marquee',
          details: `Nội dung: "${item.noiDung}"`,
          targetTimeStr: `${item.tuNgay} ${item.tuGio || '00:00'} ➔ ${item.denNgay} ${item.denGio || '23:59'}`,
          createdBy: 'Admin'
        });
      });
    }

    res.json({
      success: true,
      pending: pending.filter(item => {
        if (item.source === 'notification' && !hasAdminPermission(req.adminUser, 'notifications.view')) return false;
        const apptXns = getUserScopedXns(req.adminUser);
        if (apptXns.length === 0 || item.source === 'notification') return true;
        const m = String(item.target || '').match(/Tuyến\s+(.+)$/i);
        const ma = m ? m[1].trim().toUpperCase() : '';
        if (!ma || ma === 'BẾN DP') return true;
        const rObj = (raw.tuyenList || {})[ma] || Object.values(raw.tuyenList || {}).find(t => String(t.maTuyen || '').trim().toUpperCase() === ma);
        return !rObj || !rObj.xn || apptXns.includes(String(rObj.xn).trim());
      })
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/admin/chay-ngay-lich-hen', verifyAdmin, async (req, res) => {
  try {
    const { taskId } = req.body;
    if (!taskId) return res.status(400).json({ success: false, message: 'Thiếu mã tác vụ!' });

    const raw = await getRawData(false);
    let isExecuted = false;
    let targetName = '';

    if (Array.isArray(raw.scheduledFleetUpdates)) {
      const fleetItem = raw.scheduledFleetUpdates.find(f => f.id === taskId && f.status === 'pending');
      if (fleetItem) {
        const normMaTuyen = String(fleetItem.maTuyen).toUpperCase();
        const newCars = (fleetItem.danhSachXe || []).map(x => ({ ...x, bks: String(x.bks || '').trim().toUpperCase(), maTuyen: normMaTuyen }));
        const newBksSet = new Set(newCars.map(x => x.bks));

        const otherCars = raw.xeList.filter(x => String(x.maTuyen || '').trim().toUpperCase() !== normMaTuyen);
        const xeCuCuaTuyen = raw.xeList.filter(x => String(x.maTuyen || '').trim().toUpperCase() === normMaTuyen);

        const finalXeList = [...otherCars, ...newCars];
        xeCuCuaTuyen.forEach(xeCu => {
          if (!newBksSet.has(xeCu.bks)) {
            finalXeList.push({ ...xeCu, maTuyen: 'DP', updatedAt: new Date() });
          }
        });

        raw.xeList = finalXeList;
        fleetItem.status = 'applied';
        isExecuted = true;
        targetName = `Tuyến ${fleetItem.maTuyen}`;

      }
    }

    if (!isExecuted && Array.isArray(raw.scheduledRouteUpdates)) {
      const routeItem = raw.scheduledRouteUpdates.find(r => r.id === taskId && r.status === 'pending');
      if (routeItem) {
        const normMaTuyen = String(routeItem.maTuyen).toUpperCase();
        if (routeItem.tuyenInfo) {
          raw.tuyenList[normMaTuyen] = {
            ...(raw.tuyenList[normMaTuyen] || {}),
            ...routeItem.tuyenInfo
          };
        }
        routeItem.status = 'applied';
        isExecuted = true;
        targetName = `Tuyến ${routeItem.maTuyen}`;

      }
    }

    if (isExecuted) {
      await saveRawData(raw);
      return res.json({ success: true, message: `Đã kích hoạt áp dụng tác vụ thành công cho ${targetName}!` });
    } else {
      return res.status(404).json({ success: false, message: 'Không tìm thấy tác vụ hẹn giờ hoặc tác vụ đã được thực thi!' });
    }
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/admin/huy-lich-hen', verifyAdmin, async (req, res) => {
  try {
    const { taskId } = req.body;
    if (!taskId) return res.status(400).json({ success: false, message: 'Thiếu mã tác vụ!' });

    const raw = await getRawData(false);
    let isCancelled = false;

    if (Array.isArray(raw.scheduledFleetUpdates)) {
      const fleetItem = raw.scheduledFleetUpdates.find(f => f.id === taskId && f.status === 'pending');
      if (fleetItem) {
        fleetItem.status = 'cancelled';
        isCancelled = true;

      }
    }

    if (!isCancelled && Array.isArray(raw.scheduledRouteUpdates)) {
      const routeItem = raw.scheduledRouteUpdates.find(r => r.id === taskId && r.status === 'pending');
      if (routeItem) {
        routeItem.status = 'cancelled';
        isCancelled = true;

      }
    }

    if (isCancelled) {
      await saveRawDataFast(raw);
      return res.json({ success: true, message: `Đã hủy lịch hẹn thành công!` });
    } else {
      return res.status(404).json({ success: false, message: 'Không tìm thấy tác vụ hẹn giờ cần hủy!' });
    }
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// --- API THÔNG BÁO ---
app.get('/api/thong-bao', async (req, res) => {
  try {
    const raw = await getRawData();
    const { activeTexts } = collectActiveNotices(raw.thongBaoScheduleList, new Date(), '');
    res.json({ success: true, text: activeTexts[0] || raw.thongBaoChay || '' });
  } catch (err) {
    res.status(500).json({ success: false, text: "" });
  }
});

app.get('/api/thong-bao-chi-tiet', (req, res, next) => {
  if (req.query.admin === 'true') return verifyAdmin(req, res, next);
  return next();
}, async (req, res) => {
  try {
    const raw = await getRawData();
    const now = new Date();
    
    const scheduleList = raw.thongBaoScheduleList || [];
    const { activeTexts, routeAlerts } = collectActiveNotices(scheduleList, now, req.query.tuyen);

    let finalActiveText = "";
    if (activeTexts.length > 0) {
      finalActiveText = activeTexts.join("    •    ");
    } else {
      finalActiveText = String(raw.thongBaoChay || "").trim();
    }

    if (req.query.admin === 'true') {
      return res.json({
        success: true,
        defaultText: raw.thongBaoChay || '',
        currentActiveText: finalActiveText,
        scheduleList
      });
    }
    res.json({ success: true, currentActiveText: finalActiveText, routeAlerts });
  } catch (err) {
    res.status(500).json({ success: false, defaultText: "", scheduleList: [] });
  }
});

app.post('/api/admin/luu-thong-bao', verifyAdmin, async (req, res) => {
  try {
    const { text } = req.body;
    const raw = await getRawData(false);
    raw.thongBaoChay = text !== undefined ? text : "";
    await saveRawDataFast(raw);
    res.json({ success: true, message: 'Cập nhật thông báo mặc định thành công!' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});


function sortThongBaoSchedule(list) {
  if (!Array.isArray(list)) return [];
  return list.sort((a, b) => {
    const sa = String((a && a.tuNgay) || '') + ' ' + String((a && a.tuGio) || '00:00');
    const sb = String((b && b.tuNgay) || '') + ' ' + String((b && b.tuGio) || '00:00');
    if (sa !== sb) return sa.localeCompare(sb);
    const ea = String((a && a.denNgay) || '') + ' ' + String((a && a.denGio) || '23:59');
    const eb = String((b && b.denNgay) || '') + ' ' + String((b && b.denGio) || '23:59');
    return ea.localeCompare(eb);
  });
}

app.post('/api/admin/them-lich-thong-bao', verifyAdmin, async (req, res) => {
  try {
    const { tuNgay, tuGio, denNgay, denGio } = req.body;
    const noiDung = String(req.body.noiDung || '').trim();
    const startTime = tuGio || '00:00';
    const endTime = denGio || '23:59';
    if (!tuNgay || !denNgay || !noiDung) {
      return res.status(400).json({ success: false, message: 'Vui lòng nhập đầy đủ ngày và nội dung.' });
    }
    const windowError = validateNoticeWindow(tuNgay, startTime, denNgay, endTime);
    if (windowError) return res.status(400).json({ success: false, message: windowError });

    const raw = await getRawData(false);
    const { routeCode, error: routeError } = validateNoticeRoute(raw, req.body.maTuyen);
    if (routeError) return res.status(400).json({ success: false, message: routeError });
    const scopeCheck = isRequestWithinUserXns({ method: 'POST', body: { maTuyen: routeCode } }, req.adminUser, raw);
    if (!scopeCheck.ok) return res.status(403).json({ success: false, message: 'Tuyến áp dụng nằm ngoài phạm vi đơn vị bạn được quản lý.' });
    if (!raw.thongBaoScheduleList) raw.thongBaoScheduleList = [];

    raw.thongBaoScheduleList.push({
      id: Date.now().toString(),
      tuNgay,
      tuGio: startTime,
      denNgay,
      denGio: endTime,
      noiDung,
      maTuyen: routeCode
    });

    raw.thongBaoScheduleList = sortThongBaoSchedule(raw.thongBaoScheduleList);
    await saveRawDataFast(raw);
    res.json({ success: true, message: "Đã thêm lịch thông báo thành công!" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/admin/sua-lich-thong-bao', verifyAdmin, async (req, res) => {
  try {
    const { id, tuNgay, tuGio, denNgay, denGio, noiDung } = req.body;
    const cleanNoiDung = String(noiDung || '').trim();
    const startTime = tuGio || '00:00';
    const endTime = denGio || '23:59';
    if (!id || !tuNgay || !denNgay || !cleanNoiDung) {
      return res.status(400).json({ success: false, message: 'Vui lòng nhập đầy đủ thông tin cần cập nhật.' });
    }
    const windowError = validateNoticeWindow(tuNgay, startTime, denNgay, endTime);
    if (windowError) return res.status(400).json({ success: false, message: windowError });

    const raw = await getRawData(false);
    if (!raw.thongBaoScheduleList) raw.thongBaoScheduleList = [];
    const idx = raw.thongBaoScheduleList.findIndex(item => String(item.id) === String(id));
    if (idx === -1) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy mốc lịch để sửa.' });
    }
    const routeValue = req.body.maTuyen === undefined
      ? raw.thongBaoScheduleList[idx].maTuyen
      : req.body.maTuyen;
    const { routeCode, error: routeError } = validateNoticeRoute(raw, routeValue);
    if (routeError) return res.status(400).json({ success: false, message: routeError });
    const scopeCheck = isRequestWithinUserXns({ method: 'POST', body: { maTuyen: routeCode } }, req.adminUser, raw);
    if (!scopeCheck.ok) return res.status(403).json({ success: false, message: 'Tuyến áp dụng nằm ngoài phạm vi đơn vị bạn được quản lý.' });
    raw.thongBaoScheduleList[idx] = {
      ...raw.thongBaoScheduleList[idx],
      tuNgay,
      tuGio: startTime,
      denNgay,
      denGio: endTime,
      noiDung: cleanNoiDung,
      maTuyen: routeCode
    };
    raw.thongBaoScheduleList = sortThongBaoSchedule(raw.thongBaoScheduleList);
    await saveRawDataFast(raw);
    res.json({ success: true, message: "Đã cập nhật lịch thông báo thành công!" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/admin/xoa-lich-thong-bao', verifyAdmin, async (req, res) => {
  try {
    const { id } = req.body;
    const raw = await getRawData(false);
    if (!Array.isArray(raw.thongBaoScheduleList) || !id) {
      return res.status(400).json({ success: false, message: 'Thiếu mã lịch thông báo.' });
    }
    const target = raw.thongBaoScheduleList.find(item => String(item.id) === String(id));
    if (!target) return res.status(404).json({ success: false, message: 'Không tìm thấy mốc lịch cần xóa.' });
    const scopeCheck = isRequestWithinUserXns({ method: 'POST', body: { maTuyen: target.maTuyen || '' } }, req.adminUser, raw);
    if (!scopeCheck.ok) return res.status(403).json({ success: false, message: 'Tuyến áp dụng nằm ngoài phạm vi đơn vị bạn được quản lý.' });
    raw.thongBaoScheduleList = raw.thongBaoScheduleList.filter(item => String(item.id) !== String(id));
    await saveRawDataFast(raw);
    res.json({ success: true, message: "Đã xóa mốc lịch thành công!" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// --- AUTHENTICATION & QUẢN TRỊ NGƯỜI DÙNG ---
app.get('/api/warmup', async (req, res) => {
  try { await getRawData(false); res.json({ ok: true }); } catch (e) { res.json({ ok: false }); }
});

app.post('/api/admin/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (Buffer.byteLength(AUTH_TOKEN_SECRET) < 32) {
      return res.status(503).json({ success: false, message: 'Hệ thống chưa cấu hình xác thực quản trị.' });
    }
    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
      return res.status(400).json({ success: false, message: 'Vui lòng nhập tài khoản và mật khẩu.' });
    }

    const raw = await getRawData(false);
    if (!Array.isArray(raw.taiKhoanList)) raw.taiKhoanList = [];

    if (raw.taiKhoanList.length === 0 && username === process.env.BOOTSTRAP_ADMIN_USERNAME && password === process.env.BOOTSTRAP_ADMIN_PASSWORD) {
      await ensureBootstrapAdmin(raw);
    }

    let user = raw.taiKhoanList.find(u => u.username === username);
    if (!user) {
      const freshRaw = await getRawData(true);
      if (Array.isArray(freshRaw.taiKhoanList)) {
        user = freshRaw.taiKhoanList.find(u => u.username === username);
      }
    }
    if (!user) {
      return res.status(401).json({ success: false, message: 'Tài khoản hoặc mật khẩu không đúng.' });
    }
    if (user.status !== 'active') {
      return res.status(403).json({ success: false, message: 'Tài khoản của bạn đang bị tạm khóa!' });
    }

    if (user.username === 'quan' && user.password === '123') {
      const replacementPassword = process.env.BOOTSTRAP_ADMIN_PASSWORD;
      if (!replacementPassword || replacementPassword.length < 12) {
        return res.status(503).json({ success: false, message: 'Tài khoản mặc định đã bị vô hiệu hóa. Hãy cấu hình mật khẩu quản trị mới.' });
      }
      user.password = await hashPassword(replacementPassword);
      await saveRawDataFast(raw);
    }

    const passwordCheck = await verifyPassword(password, user.password);
    if (!passwordCheck.valid) {
      return res.status(401).json({ success: false, message: 'Tài khoản hoặc mật khẩu không đúng.' });
    }
    if (passwordCheck.needsRehash) {
      user.password = await hashPassword(password);
      await saveRawDataFast(raw);
    }

    return res.json({
      success: true, 
      role: user.role, 
      permissions: expandAdminPermissions(user.permissions || []), allowedXns: getAllowedXns(user), allowedXns: getAllowedXns(user),
      token: createAdminToken(user.username, AUTH_TOKEN_SECRET, Date.now(), user.tokenVersion || 0),
      message: 'Đăng nhập thành công!' 
    });
  } catch (err) {
    console.error('Lỗi đăng nhập quản trị:', err.message);
    return res.status(500).json({ success: false, message: 'Không thể đăng nhập lúc này.' });
  }
});

app.get('/api/admin/danh-sach-tai-khoan', verifyAdmin, async (req, res) => {
  try {
    const raw = await getRawData();
    const actorXns = getUserScopedXns(req.adminUser);
    const accounts = (raw.taiKhoanList || []).filter(account => {
      if (actorXns.length === 0) return true;
      const targetXns = getUserScopedXns(account);
      return targetXns.length > 0 && targetXns.every(x => actorXns.includes(x));
    }).map(({ password, ...account }) => ({
      ...account,
      permissions: expandAdminPermissions(account.permissions || [])
    }));
    res.json({ success: true, data: accounts });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/admin/dang-ky', verifyAdmin, async (req, res) => {
  try {
    const { targetUsername, password, role, permissions, allowedXns } = req.body;
    if (typeof targetUsername !== 'string' || !targetUsername.trim() || typeof password !== 'string' || password.length < 12) {
      return res.status(400).json({ success: false, message: 'Tên tài khoản và mật khẩu tối thiểu 12 ký tự là bắt buộc.' });
    }
    if (role && !['master', 'staff'].includes(role)) return res.status(400).json({ success: false, message: 'Vai trò không hợp lệ.' });
    const allowedPermissions = [...ADMIN_PERMISSIONS, 'tuyen', 'xe', 'bieudo'];
    if (permissions !== undefined && (!Array.isArray(permissions) || permissions.some(permission => !allowedPermissions.includes(permission)))) {
      return res.status(400).json({ success: false, message: 'Danh sách quyền không hợp lệ.' });
    }
    const expandedPermissions = expandAdminPermissions(permissions || []);
    if (!canGrantAdminPermissions(expandedPermissions, req.adminUser)) {
      return res.status(403).json({ success: false, message: 'Không thể cấp quyền vượt quá quyền hiện có của bạn.' });
    }
    const normalizedXns = normalizeAllowedXns(allowedXns);
    if (normalizedXns === null) {
      return res.status(400).json({ success: false, message: 'Danh sách đơn vị chủ quản không hợp lệ.' });
    }
    if (!canManageAccountScope(req.adminUser, normalizedXns || [])) {
      return res.status(403).json({ success: false, message: 'Không thể tạo tài khoản ngoài phạm vi đơn vị của bạn.' });
    }

    const raw = await getRawData(false);
    if (!raw.taiKhoanList) raw.taiKhoanList = [];

    if (raw.taiKhoanList.some(u => u.username === targetUsername)) {
      return res.status(400).json({ success: false, message: 'Tên tài khoản đã tồn tại!' });
    }

    raw.taiKhoanList.push({
      username: targetUsername.trim(),
      password: await hashPassword(password),
      role: role || 'staff',
      permissions: expandedPermissions,
      allowedXns: normalizedXns || [],
      status: 'active'
    });

    await saveRawDataFast(raw);
    res.json({ success: true, message: 'Tạo tài khoản thành công!' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/admin/sua-tai-khoan', verifyAdmin, async (req, res) => {
  try {
    const { targetUsername, status, role, permissions, allowedXns, rootPin } = req.body;
    if (status !== undefined && !['active', 'locked'].includes(status)) {
      return res.status(400).json({ success: false, message: 'Trạng thái tài khoản không hợp lệ.' });
    }
    if (role !== undefined && !['master', 'staff'].includes(role)) {
      return res.status(400).json({ success: false, message: 'Vai trò không hợp lệ.' });
    }
    const allowedPermissions = [...ADMIN_PERMISSIONS, 'tuyen', 'xe', 'bieudo'];
    if (permissions !== undefined && (!Array.isArray(permissions) || permissions.some(permission => !allowedPermissions.includes(permission)))) {
      return res.status(400).json({ success: false, message: 'Danh sách quyền không hợp lệ.' });
    }
    const expandedPermissions = permissions === undefined ? undefined : expandAdminPermissions(permissions);
    const raw = await getRawData(false);
    if (!raw.taiKhoanList) raw.taiKhoanList = [];

    const user = raw.taiKhoanList.find(u => u.username === targetUsername);
    if (!user) return res.status(404).json({ success: false, message: 'Không tìm thấy tài khoản!' });
    if (user.role === 'master' && req.adminUser.role !== 'master') {
      return res.status(403).json({ success: false, message: 'Chỉ quản trị tối cao mới được sửa tài khoản Master.' });
    }
    if (expandedPermissions && !canUpdateAdminPermissions(user.permissions || [], expandedPermissions, req.adminUser)) {
      return res.status(403).json({ success: false, message: 'Chỉ có thể thay đổi các quyền bạn đang sở hữu.' });
    }
    if (!canManageAccountScope(req.adminUser, user.allowedXns || [])) {
      return res.status(403).json({ success: false, message: 'Tài khoản nằm ngoài phạm vi đơn vị của bạn.' });
    }
    const normalizedXns = normalizeAllowedXns(allowedXns);
    if (normalizedXns === null) {
      return res.status(400).json({ success: false, message: 'Danh sách đơn vị chủ quản không hợp lệ.' });
    }
    if (normalizedXns !== undefined && !canManageAccountScope(req.adminUser, normalizedXns)) {
      return res.status(403).json({ success: false, message: 'Không thể giao quyền ngoài phạm vi đơn vị của bạn.' });
    }

    if (status) user.status = status;
    if (role) user.role = role;
    if (expandedPermissions) user.permissions = expandedPermissions;
    if (normalizedXns !== undefined) user.allowedXns = normalizedXns;

    await saveRawDataFast(raw);
    res.json({ success: true, message: 'Cập nhật tài khoản thành công!' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/admin/doi-mat-khau', verifyAdmin, async (req, res) => {
  try {
    const { targetUsername, newPassword, rootPin } = req.body;
    if (typeof targetUsername !== 'string' || !targetUsername || typeof newPassword !== 'string' || newPassword.length < 12) {
      return res.status(400).json({ success: false, message: 'Mật khẩu mới phải có ít nhất 12 ký tự.' });
    }

    const raw = await getRawData(false);
    if (!raw.taiKhoanList) raw.taiKhoanList = [];

    const user = raw.taiKhoanList.find(u => u.username === targetUsername);
    if (!user) return res.status(404).json({ success: false, message: 'Không tìm thấy tài khoản!' });
    if (user.role === 'master' && req.adminUser.role !== 'master') {
      return res.status(403).json({ success: false, message: 'Chỉ quản trị tối cao mới được đổi mật khẩu tài khoản Master.' });
    }
    if (!canManageAccountScope(req.adminUser, user.allowedXns || [])) {
      return res.status(403).json({ success: false, message: 'Tài khoản nằm ngoài phạm vi đơn vị của bạn.' });
    }

    user.password = await hashPassword(newPassword);
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    await saveRawDataFast(raw);
    res.json({ success: true, message: `Đã đổi mật khẩu cho tài khoản [${targetUsername}] thành công!` });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/admin/xoa-tai-khoan', verifyAdmin, async (req, res) => {
  try {
    const { targetUsername } = req.body;
    const raw = await getRawData(false);
    if (!raw.taiKhoanList) raw.taiKhoanList = [];

    const user = raw.taiKhoanList.find(u => u.username === targetUsername);
    if (!user) return res.status(404).json({ success: false, message: 'Không tìm thấy tài khoản!' });
    if (user.role === 'master' && req.adminUser.role !== 'master') {
      return res.status(403).json({ success: false, message: 'Chỉ quản trị tối cao mới được xóa tài khoản Master.' });
    }
    if (!canManageAccountScope(req.adminUser, user.allowedXns || [])) {
      return res.status(403).json({ success: false, message: 'Tài khoản nằm ngoài phạm vi đơn vị của bạn.' });
    }
    raw.taiKhoanList = raw.taiKhoanList.filter(u => u.username !== targetUsername);
    await saveRawDataFast(raw);
    res.json({ success: true, message: 'Đã xóa tài khoản thành công!' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// --- QUẢN LÝ DANH MỤC MÁC XE MẪU ---
app.get('/api/admin/danh-sach-xe-mau', verifyAdmin, async (req, res) => {
  try {
    const raw = await getRawData();
    res.json({ success: true, data: raw.danhMucXeMau || [] });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/admin/luu-xe-mau', verifyAdmin, async (req, res) => {
  try {
    const { chungLoai, sucChua, namSx } = req.body;
    if (!chungLoai) return res.status(400).json({ success: false, message: 'Thiếu chủng loại xe mẫu!' });
    const raw = await getRawData(false);
    if (!Array.isArray(raw.danhMucXeMau)) raw.danhMucXeMau = [];
    
    const cleanNamSx = String(namSx || '').trim();
    const idx = raw.danhMucXeMau.findIndex(m => 
      m.chungLoai.toLowerCase() === chungLoai.toLowerCase() && 
      String(m.namSx || '').trim() === cleanNamSx
    );

    if (idx >= 0) {
      raw.danhMucXeMau[idx] = { chungLoai, sucChua, namSx: cleanNamSx };
    } else {
      raw.danhMucXeMau.push({ chungLoai, sucChua, namSx: cleanNamSx });
    }
    
    await saveRawDataFast(raw);
    res.json({ success: true, message: 'Lưu mác xe mẫu thành công!' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/admin/xoa-xe-mau', verifyAdmin, async (req, res) => {
  try {
    const { chungLoai, namSx } = req.body;
    const raw = await getRawData(false);
    if (!Array.isArray(raw.danhMucXeMau)) raw.danhMucXeMau = [];
    const cleanNamSx = String(namSx || '').trim();
    
    raw.danhMucXeMau = raw.danhMucXeMau.filter(m => !(m.chungLoai === chungLoai && String(m.namSx || '').trim() === cleanNamSx));
    
    await saveRawDataFast(raw);
    res.json({ success: true, message: 'Đã xóa mác xe mẫu thành công!' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/admin/import-xe-mau', verifyAdmin, async (req, res) => {
  try {
    const { rawText } = req.body;
    if (!rawText) return res.status(400).json({ success: false, message: 'Thiếu dữ liệu!' });
    const raw = await getRawData(false);
    if (!Array.isArray(raw.danhMucXeMau)) raw.danhMucXeMau = [];

    const lines = rawText.split('\n');
    let count = 0;
    lines.forEach(line => {
      const parts = line.split(/[\t]+/).length > 1 ? line.split(/[\t]+/).map(p => p.trim()) : line.split(/\s{2,}/).map(p => p.trim());
      const chungLoai = parts[0];
      const sucChua = parts[1] || '';
      const namSx = parts[2] || '';
      if (chungLoai) {
        const cleanNamSx = String(namSx || '').trim();
        const existing = raw.danhMucXeMau.find(m => m.chungLoai.toLowerCase() === chungLoai.toLowerCase() && String(m.namSx || '').trim() === cleanNamSx);
        if (!existing) {
          raw.danhMucXeMau.push({ 
            chungLoai, 
            sucChua: sucChua.toLowerCase().includes('chỗ') ? sucChua : (sucChua ? `${sucChua} chỗ` : ''),
            namSx: cleanNamSx 
          });
          count++;
        }
      }
    });

    await saveRawDataFast(raw);
    res.json({ success: true, message: `Import thành công ${count} mác xe mẫu mới!` });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/admin/xoa-tat-ca-xe-mau', verifyAdmin, async (req, res) => {
  try {
    const raw = await getRawData(false);
    raw.danhMucXeMau = [];
    await saveRawDataFast(raw);
    res.json({ success: true, message: "Đã dọn sạch danh mục mác xe mẫu thành công!" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// --- QUẢN LÝ ĐỘI XE THEO TUYẾN & HẸN GIỜ ĐIỀU CHUYỂN BẾN DP ---
app.post('/api/admin/luu-doi-xe-tuyen', verifyAdmin, async (req, res) => {
  try {
    const { maTuyen, danhSachXe, ngayApDung, status, trangThai } = req.body;
    const requestedStatus = status ?? trangThai;
    if (!maTuyen) return res.status(400).json({ success: false, message: 'Thiếu mã tuyến!' });
    const raw = await getRawData(false);
    if (!Array.isArray(raw.xeList)) raw.xeList = [];
    if (!Array.isArray(raw.danhMucXeMau)) raw.danhMucXeMau = [];
    if (!Array.isArray(raw.scheduledFleetUpdates)) raw.scheduledFleetUpdates = [];

    const normMaTuyen = String(maTuyen).trim().toUpperCase();
    const existingRoute = raw.tuyenList[normMaTuyen];
    const currentStatus = existingRoute?.status || 'active';
    if (existingRoute && requestedStatus && requestedStatus !== currentStatus && !hasAdminPermission(req.adminUser, 'routes.status')) {
      return res.status(403).json({ success: false, message: 'Tài khoản không có quyền đổi trạng thái tuyến.' });
    }
    const today = getVietnamTodayISO();
    const ngayHieuLuc = ngayApDung ? parseDateToISO(ngayApDung) : today;

    const newCarsForRoute = (danhSachXe || []).map(x => {
      let bksUpper = String(x.bks || '').trim().toUpperCase();
      let inputChungLoai = x.chungLoai || '';
      let inputNamSx = String(x.namSx || '').trim();

      let mauChuan = raw.danhMucXeMau.find(m => 
        m.chungLoai.toLowerCase() === inputChungLoai.toLowerCase() && 
        String(m.namSx || '').trim() === inputNamSx
      );

      return {
        bks: bksUpper,
        maTuyen: normMaTuyen,
        chungLoai: mauChuan ? mauChuan.chungLoai : inputChungLoai,
        sucChua: mauChuan ? mauChuan.sucChua : (x.sucChua || ''),
        nhanHieu: x.nhanHieu || '',
        namSx: mauChuan ? mauChuan.namSx : inputNamSx
      };
    }).filter(x => x.bks);

    if (ngayHieuLuc > today) {
      raw.scheduledFleetUpdates = raw.scheduledFleetUpdates.filter(
        item => String(item.maTuyen).trim().toUpperCase() !== normMaTuyen || item.status !== 'pending'
      );

      raw.scheduledFleetUpdates.push({
        id: Date.now().toString(),
        maTuyen: normMaTuyen,
        danhSachXe: newCarsForRoute,
        ngayApDung: ngayHieuLuc,
        status: 'pending',
        createdAt: new Date(),
        createdBy: req.adminUser ? req.adminUser.username : 'Admin'
      });

      await saveRawData(raw);
      return res.json({ 
        success: true, 
        message: `Đã lên lịch thành công! Đội xe sẽ tự động áp dụng và đẩy xe cũ về bến DP vào ngày ${ngayApDung}. Dàn xe hiện tại vẫn giữ nguyên.` 
      });
    }

    raw.scheduledFleetUpdates = raw.scheduledFleetUpdates.filter(
      item => String(item.maTuyen).trim().toUpperCase() !== normMaTuyen || item.status !== 'pending'
    );

    const bksXeMoiSet = new Set(newCarsForRoute.map(x => x.bks));
    const otherCars = raw.xeList.filter(x => String(x.maTuyen || '').trim().toUpperCase() !== normMaTuyen);
    const xeCuCuaTuyen = raw.xeList.filter(x => String(x.maTuyen || '').trim().toUpperCase() === normMaTuyen);

    const finalXeList = [...otherCars];
    finalXeList.push(...newCarsForRoute);

    xeCuCuaTuyen.forEach(xeCu => {
      if (!bksXeMoiSet.has(xeCu.bks)) {
        finalXeList.push({
          ...xeCu,
          maTuyen: 'DP',
          updatedAt: new Date()
        });
      }
    });

    raw.xeList = finalXeList;

    if (raw.tuyenList && raw.tuyenList[normMaTuyen]) {
      raw.tuyenList[normMaTuyen].soXeKh = newCarsForRoute.length;
      raw.tuyenList[normMaTuyen].soXe = newCarsForRoute.length;
    }

    await saveRawData(raw);
    res.json({ success: true, message: `Lưu đội xe tuyến ${normMaTuyen} thành công (${newCarsForRoute.length} xe), xe cũ đã được tự động điều chuyển về bến DP!` });
  } catch (err) {
    console.error('Lỗi lưu đội xe:', err);
    res.status(500).json({ success: false, message: 'Lỗi server: ' + err.message });
  }
});

// --- API QUẢN LÝ THÔNG TIN TUYẾN & HẸN NGÀY ĐỔI LỘ TRÌNH / XÍ NGHIỆP ---
app.post(['/api/save-tuyen', '/api/tuyen-moi'], verifyAdmin, async (req, res) => {
  try {
    const { maTuyen, tenTuyen, xn, dauA, dauB, tramDi, tramVe, soXeVd, soXeKh, loaiXe, sucChua, status, trangThai, ngayApDung } = req.body;
    const requestedStatus = status ?? trangThai;
    if (!maTuyen) return res.status(400).json({ success: false, message: 'Thiếu mã tuyến!' });

    const raw = await getRawData(false);
    if (!raw.tuyenList) raw.tuyenList = {};
    if (!Array.isArray(raw.scheduledRouteUpdates)) raw.scheduledRouteUpdates = [];

    const normMaTuyen = String(maTuyen).trim().toUpperCase();
    const today = getVietnamTodayISO();
    const ngayHieuLuc = ngayApDung ? parseDateToISO(ngayApDung) : today;

    const newTuyenInfo = {
      maTuyen: normMaTuyen, 
      tenTuyen: tenTuyen || `${normMaTuyen}. Tuyến ${normMaTuyen}`,
      xn: xn || "", 
      dauA: dauA || "", 
      dauB: dauB || "",
      tramDi: tramDi || "",
      tramVe: tramVe || "",
      soXeVd: parseInt(soXeVd, 10) || raw.tuyenList[normMaTuyen]?.soXeVd || 0,
      soXeKh: parseInt(soXeKh, 10) || raw.tuyenList[normMaTuyen]?.soXeKh || 0, 
      soXe: parseInt(soXeKh, 10) || raw.tuyenList[normMaTuyen]?.soXe || 0,
      loaiXe: loaiXe || raw.tuyenList[normMaTuyen]?.loaiXe || "", sucChua: sucChua || raw.tuyenList[normMaTuyen]?.sucChua || "", 
      status: requestedStatus || "active"
    };

    if (ngayHieuLuc > today) {
      raw.scheduledRouteUpdates = raw.scheduledRouteUpdates.filter(
        item => String(item.maTuyen).trim().toUpperCase() !== normMaTuyen || item.status !== 'pending'
      );

      raw.scheduledRouteUpdates.push({
        id: Date.now().toString(),
        maTuyen: normMaTuyen,
        tuyenInfo: newTuyenInfo,
        ngayApDung: ngayHieuLuc,
        status: 'pending',
        createdAt: new Date(),
        createdBy: req.adminUser ? req.adminUser.username : 'Admin'
      });

      await saveRawData(raw);
      return res.json({ 
        success: true, 
        message: `Đã lên lịch thành công! Thông tin/Lộ trình Tuyến ${normMaTuyen} sẽ tự động cập nhật vào ngày ${ngayApDung}. Dữ liệu hiện tại giữ nguyên.` 
      });
    }

    raw.scheduledRouteUpdates = raw.scheduledRouteUpdates.filter(
      item => String(item.maTuyen).trim().toUpperCase() !== normMaTuyen || item.status !== 'pending'
    );

    raw.tuyenList[normMaTuyen] = newTuyenInfo;

    await saveRawDataFast(raw);
    res.json({ success: true, message: 'Lưu tuyến thành công!' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// --- TRA CỨU DANH MỤC & DỮ LIỆU TUYẾN ---
app.get('/api/danh-muc', (req, res, next) => {
  if (req.query.admin === 'true') return verifyAdmin(req, res, next);
  return next();
}, async (req, res) => {
  try {
    const isAdmin = req.query.admin === 'true';
    const raw = await getRawData();
    const canViewRouteDetails = !isAdmin || hasAdminPermission(req.adminUser, 'routes.view') || hasAdminPermission(req.adminUser, 'fleet.view');
    const canViewAdminRoutes = canViewRouteDetails || (isAdmin && (
      hasAdminPermission(req.adminUser, 'charts.view') ||
      hasAdminPermission(req.adminUser, 'roster.view') ||
      hasAdminPermission(req.adminUser, 'notifications.view')
    ));
    const canViewAdminCharts = !isAdmin || hasAdminPermission(req.adminUser, 'charts.view') || hasAdminPermission(req.adminUser, 'roster.view');
    const scopedXns = isAdmin ? getUserScopedXns(req.adminUser) : [];
    let danhMucList = [];
    let allRoutesList = [];
    const activeRouteNames = new Set();
    const routeByCode = new Map();
    const normCode = (v) => {
      const m = String(v || '').trim().match(/^([0-9A-Za-z]+)/);
      return m ? m[1].toUpperCase().replace(/[^0-9A-Z]/g, '') : '';
    };
    if (raw.tuyenList && typeof raw.tuyenList === 'object') {
      for (let k in raw.tuyenList) {
        const item = raw.tuyenList[k];
        if (scopedXns.length > 0 && !scopedXns.includes(String(item.xn || '').trim())) continue;
        const code = normCode(item.maTuyen || k);
        if (code) routeByCode.set(code, item);
        if (isAdmin || item.status !== 'locked') {
          activeRouteNames.add(item.tenTuyen || k);
          allRoutesList.push({
            maTuyen: item.maTuyen || k, tenTuyen: item.tenTuyen || k, xn: item.xn || "",
            dauA: item.dauA || "", dauB: item.dauB || "", tramDi: item.tramDi || "", tramVe: item.tramVe || "",
            soXeVd: item.soXeVd || 0, soXeKh: item.soXeKh || item.soXe || 0,
            loaiXe: item.loaiXe || "", sucChua: item.sucChua || "", status: item.status || "active"
          });
        }
      }
    }
    if (canViewAdminCharts && Array.isArray(raw.bieuDoList)) {
      danhMucList = raw.bieuDoList
        .map(item => {
          const code = normCode(item.tuyen) || normCode(item.tenTab);
          const matchedRoute = code ? routeByCode.get(code) : null;
          return { item, code, matchedRoute };
        })
        .filter(({ item, matchedRoute }) => {
          if (scopedXns.length > 0) {
            const chartXn = String((matchedRoute && matchedRoute.xn) || item.xn || '').trim();
            if (!chartXn || !scopedXns.includes(chartXn)) return false;
          }
          return isAdmin ? true : (matchedRoute ? matchedRoute.status !== 'locked' : activeRouteNames.has(item.tuyen));
        })
        .map(({ item, code, matchedRoute }) => ({
          maTuyen: (matchedRoute && matchedRoute.maTuyen) || code || "",
          xn: (matchedRoute && matchedRoute.xn) || item.xn || "",
          tuyen: (matchedRoute && matchedRoute.tenTuyen) || item.tuyen || "",
          bieuDo: item.bieuDo || "", tenTab: item.tenTab || ""
        }));
    }
    const dashboard = isAdmin && hasAdminPermission(req.adminUser, 'dashboard.view')
      ? Object.values(raw.tuyenList || {}).reduce((summary, route) => {
        const vehicles = parseInt(route.soXeVd || route.soXe, 10) || 0;
        const planned = parseInt(route.soXeKh || route.soXe, 10) || 0;
        if (route.status === 'locked') {
          summary.lockedRoutes++;
          summary.lockedVehicles += planned || vehicles;
        } else {
          summary.activeRoutes++;
          summary.activeVehicles += vehicles;
          summary.plannedVehicles += planned;
        }
        summary.totalRoutes++;
        return summary;
      }, { totalRoutes: 0, activeRoutes: 0, lockedRoutes: 0, activeVehicles: 0, plannedVehicles: 0, lockedVehicles: 0 })
      : null;

    res.json({
      success: true,
      data: danhMucList,
      allRoutes: canViewRouteDetails
        ? allRoutesList
        : canViewAdminRoutes
          ? allRoutesList.map(({ maTuyen, tenTuyen, xn }) => ({ maTuyen, tenTuyen, xn }))
          : [],
      bieuDoList: canViewAdminCharts ? (isAdmin ? raw.bieuDoList || [] : []) : [],
      dashboard
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.get('/api/table-data', async (req, res) => {
  try {
    const tabName = req.query.tab;
    const tuyenQuery = req.query.tuyen;
    if (!tabName) {
      return res.status(400).json({ success: false, message: 'Thiếu thông tin tab biểu đồ!' });
    }

    const raw = await getRawData();
    const bieuDoList = raw.bieuDoList || [];
    
    let found = bieuDoList.find(b => String(b.tenTab || '').trim() === String(tabName).trim());
    
    if (!found && tuyenQuery) {
      const matchMa = tuyenQuery.match(/^([A-Za-z0-9]+)/);
      const targetMa = matchMa ? matchMa[1].toUpperCase() : tuyenQuery.toUpperCase();

      found = bieuDoList.find(b => {
        const bTuyen = String(b.tuyen || '').trim().toUpperCase();
        const bTab = String(b.tenTab || '').trim().toUpperCase();
        const matchB = bTuyen.match(/^([A-Za-z0-9]+)/) || bTab.match(/^([A-Za-z0-9]+)/);
        return matchB && matchB[1].toUpperCase() === targetMa;
      });
    }

    if (!found) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy dữ liệu biểu đồ cho tab này!' });
    }

    const foundRouteName = String(found.tuyen || tuyenQuery || '').trim();
    const foundRouteCode = foundRouteName.match(/^([A-Za-z0-9]+)/)?.[1]?.toUpperCase();
    const foundRoute = foundRouteCode && (raw.tuyenList?.[foundRouteCode] || Object.values(raw.tuyenList || {}).find(route => String(route.maTuyen || '').toUpperCase() === foundRouteCode));
    if (foundRoute?.status === 'locked') {
      return res.status(404).json({ success: false, message: 'Tuyến hiện không hoạt động.' });
    }

    let dauA = "Đầu A", dauB = "Đầu B";
    if (raw.tuyenList && tuyenQuery) {
      const matchMa = tuyenQuery.match(/^([A-Za-z0-9]+)/);
      const targetMa = matchMa ? matchMa[1].toUpperCase() : tuyenQuery.toUpperCase();

      for (let k in raw.tuyenList) {
        let t = raw.tuyenList[k];
        let maT = String(t.maTuyen || k).trim().toUpperCase();
        if (maT === targetMa) {
          dauA = t.dauA || "Đầu A";
          dauB = t.dauB || "Đầu B";
          break;
        }
      }
    }

    res.json({
      success: true,
      rawData: found.rawData || [],
      dauA: dauA,
      dauB: dauB
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.get('/api/chi-tiet-tuyen', async (req, res) => {
  try {
    const queryTuyen = String(req.query.maTuyen || req.query.tuyen || '').trim().toUpperCase();
    if (!queryTuyen) return res.json({ success: false, message: "Thiếu mã tuyến!" });

    const raw = await getRawData();
    let tuyenInfo = null;

    const matchMa = queryTuyen.match(/^([A-Za-z0-9]+)/);
    const targetMa = matchMa ? matchMa[1].toUpperCase() : queryTuyen;

    if (raw.tuyenList) {
      for (let k in raw.tuyenList) {
        const t = raw.tuyenList[k];
        const maT = String(t.maTuyen || k).trim().toUpperCase();
        if (maT === targetMa) {
          tuyenInfo = t;
          break;
        }
      }

      if (!tuyenInfo) {
        for (let k in raw.tuyenList) {
          const t = raw.tuyenList[k];
          const tenT = String(t.tenTuyen || '').trim().toUpperCase();
          const regex = new RegExp('^' + targetMa + '([\\s\\.-]|$)', 'i');
          if (regex.test(tenT)) {
            tuyenInfo = t;
            break;
          }
        }
      }
    }

    if (!tuyenInfo) {
      return res.json({
        success: true,
        maTuyen: targetMa,
        tenTuyen: queryTuyen,
        dauA: "Đầu A",
        dauB: "Đầu B",
        tramDi: "",
        tramVe: ""
      });
    }
    if (tuyenInfo.status === 'locked') {
      return res.status(404).json({ success: false, message: 'Tuyến hiện không hoạt động.' });
    }

    res.json({
      success: true,
      maTuyen: tuyenInfo.maTuyen || targetMa,
      tenTuyen: tuyenInfo.tenTuyen || queryTuyen,
      dauA: tuyenInfo.dauA || "Đầu A",
      dauB: tuyenInfo.dauB || "Đầu B",
      tramDi: tuyenInfo.tramDi || "",
      tramVe: tuyenInfo.tramVe || ""
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.get('/api/bus-data', verifyAdmin, async (req, res) => {
  try {
    const data = await getRawData();
    const safeData = {
      ...data,
      taiKhoanList: (data.taiKhoanList || []).map(({ password, ...account }) => account)
    };
    res.json(safeData);
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.post(['/api/bus-data', '/api/save-data'], verifyAdmin, async (req, res) => {
  try { 
    await saveRawData(req.body); 
    res.json({ success: true, message: 'Lưu thành công!' }); 
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.post('/api/toggle-status-tuyen', verifyAdmin, async (req, res) => {
  try {
    const { maTuyen, status } = req.body;
    const raw = await getRawData(false);
    if (!raw.tuyenList || !raw.tuyenList[maTuyen]) return res.status(404).json({ success: false, message: 'Không tìm thấy mã tuyến!' });
    raw.tuyenList[maTuyen].status = status;
    await saveRawDataFast(raw);
    res.json({ success: true, message: 'Cập nhật trạng thái thành công!' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.post('/api/xoa-tuyen', verifyAdmin, async (req, res) => {
  try {
    const maTuyen = String(req.body?.maTuyen || '').trim().toUpperCase();
    if (!maTuyen) return res.status(400).json({ success: false, message: 'Thiếu mã tuyến!' });
    if (maTuyen === 'DP') return res.status(400).json({ success: false, message: 'Không thể xóa bến dự phòng DP!' });

    const raw = await getRawData(false);
    const deletion = deleteRouteData(raw, maTuyen);
    if (!deletion) return res.status(404).json({ success: false, message: 'Không tìm thấy mã tuyến!' });

    await saveRawDataFast(raw);
    res.json({
      success: true,
      message: `Đã xóa tuyến ${maTuyen}; chuyển ${deletion.vehicleCount} xe về bến DP và hủy ${deletion.cancelledSchedules} lịch đang chờ. Biểu đồ và lịch sử xếp nốt được giữ lại.`
    });
  } catch (err) {
    console.error('Lỗi xóa tuyến:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/admin/quet-bieu-do-ai', verifyAdmin, async (req, res) => {
  try {
    const apiKey = (process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey) {
      return res.status(400).json({ success: false, message: 'Chưa cấu hình GEMINI_API_KEY trên Render!' });
    }

    const { fileDataBase64, mimeType } = req.body || {};
    if (!fileDataBase64 || !mimeType) {
      return res.status(400).json({ success: false, message: 'Thiếu dữ liệu file Ảnh hoặc PDF!' });
    }

    const cleanBase64 = String(fileDataBase64).replace(/^data:[^;]+;base64,/, '');
    const prompt = [
      'Trích xuất bảng biểu đồ chạy xe buýt từ ảnh/PDF thành JSON gọn (không bọc markdown):',
      '{',
      '  "tieuDe": ["Dòng tiêu đề 1", "Dòng tiêu đề 2"],',
      '  "ngayHieuLuc": "DD/MM/YYYY hoặc rỗng",',
      '  "ngayApDungList": ["2","3","4","5","6","7","CN"],',
      '  "dauA": "Tên đầu A",',
      '  "dauB": "Tên đầu B",',
      '  "tableLines": [',
      '    "NỐT|ĐẦU A-B|GIỜ XE XUẤT BẾN||||LƯỢT",',
      '    "1|Đầu A|5:00||7:30||12",',
      '    "|Đầu B||6:15||8:45|"',
      '  ],',
      '  "warnings": []',
      '}',
      'Quy tắc:',
      '- Mỗi nốt xe = ĐÚNG 2 dòng liên tiếp trong tableLines, ngăn cách cột bằng dấu |',
      '- Dòng 1: số Nốt | tên Đầu A | các giờ đầu A hoặc "Thay ca" | tổng Lượt.',
      '- Dòng 2: rỗng | tên Đầu B | các giờ đầu B | rỗng.',
      '- Giữ đúng vị trí cột trống giữa các dấu | để các cột giờ thẳng hàng dọc (cả mẫu lệch cột lẫn mẫu 2 giờ trên/dưới trong 1 ô).',
      '- Sửa lỗi gõ lặp kiểu "10:50 :50" -> "10:50" và ghi vào warnings.',
      '- ngayApDungList: cả tuần -> ["2","3","4","5","6","7","CN"], T2-T7 -> ["2","3","4","5","6","7"], CN -> ["CN"].'
    ].join('\n');

    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const errors = [];

    const callGemini = async (modelName, disableThinking = true) => {
      const cleanModel = String(modelName).replace(/^models\//, '');
      const genConfig = {
        temperature: 0.1,
        responseMimeType: 'application/json'
      };
      if (disableThinking) {
        genConfig.thinkingConfig = { thinkingBudget: 0 };
      }
      const resp = await fetch(
        'https://generativelanguage.googleapis.com/v1beta/models/' + cleanModel + ':generateContent?key=' + encodeURIComponent(apiKey),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(25000),
          body: JSON.stringify({
            contents: [{
              parts: [
                { text: prompt },
                { inline_data: { mime_type: mimeType, data: cleanBase64 } }
              ]
            }],
            generationConfig: genConfig
          })
        }
      );
      const data = await resp.json();
      if (!resp.ok) {
        const msg = data?.error?.message || ('HTTP ' + resp.status);
        if (disableThinking && /thinking/i.test(msg)) {
          return callGemini(cleanModel, false);
        }
        const err = new Error(cleanModel + ': ' + msg);
        err.status = resp.status;
        err.rawMsg = msg;
        throw err;
      }
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      const cleanedJson = rawText.replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
      return JSON.parse(cleanedJson);
    };

    let parsedResult = null;

    // Danh sach model toc do cao, ho tro Free Tier & tat thinking de boc bang 3-5s
    const fastModels = [
      'gemini-3-flash-preview',
      'gemini-3.1-flash-lite-preview',
      'gemini-2.5-flash',
      'gemini-2.5-flash-lite'
    ];

    for (const modelName of fastModels) {
      try {
        parsedResult = await callGemini(modelName, true);
        if (parsedResult) break;
      } catch (e) {
        errors.push(e.message);
        const isTransient = e.status === 503 || e.status === 429 || /high demand|overloaded|unavailable/i.test(e.rawMsg || '');
        if (isTransient) {
          await sleep(800);
          try {
            parsedResult = await callGemini(modelName, true);
            if (parsedResult) break;
          } catch (e2) {
            errors.push(e2.message);
          }
        }
      }
    }

    if (!parsedResult || (!Array.isArray(parsedResult.tableLines) && !Array.isArray(parsedResult.rows))) {
      return res.status(502).json({
        success: false,
        message: 'AI chưa bóc tách được bảng: ' + (errors.join(' | ') || 'Lỗi định dạng')
      });
    }

    let rows = Array.isArray(parsedResult.tableLines)
      ? parsedResult.tableLines.map(line => String(line).split('|').map(c => c.trim()))
      : parsedResult.rows;
    const maxCols = Math.max(...rows.map(r => r.length), 1);
    rows = rows.map(r => {
      const copy = [...r];
      while (copy.length < maxCols) copy.push('');
      return copy;
    });

    res.json({
      success: true,
      data: {
        tieuDe: parsedResult.tieuDe || [],
        ngayHieuLuc: parsedResult.ngayHieuLuc || '',
        ngayApDungList: parsedResult.ngayApDungList || [],
        dauA: parsedResult.dauA || '',
        dauB: parsedResult.dauB || '',
        rows,
        warnings: parsedResult.warnings || []
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Lỗi xử lý AI: ' + err.message });
  }
});

app.post('/api/luu-bieu-do', verifyAdmin, async (req, res) => {
  try {
    const { xn, tuyen, bieuDo, tenTab, rawData } = req.body;
    if (!tuyen || !tenTab || !Array.isArray(rawData)) return res.status(400).json({ success: false, message: 'Thiếu dữ liệu biểu đồ hợp lệ.' });
    const validation = validateScheduleRawData(rawData);
    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        message: validation.errors.join(' '),
        errors: validation.errors
      });
    }
    const raw = await getRawData(false);
    const routeReadiness = getScheduleRouteReadiness(raw, tuyen);
    if (!routeReadiness) return res.status(400).json({ success: false, message: 'Không tìm thấy tuyến cần lưu biểu đồ.' });
    const { routeCode, assignedVehicles } = routeReadiness;
    const scopeCheck = isRequestWithinUserXns({ method: 'POST', body: { maTuyen: routeCode } }, req.adminUser, raw);
    if (!scopeCheck.ok) return res.status(403).json({ success: false, message: 'Tuyến này nằm ngoài phạm vi đơn vị bạn được quản lý.' });
    if (assignedVehicles === 0 && req.body.confirmMissingVehicles !== true) {
      return res.status(409).json({
        success: false,
        needsConfirmation: true,
        message: 'Tuyến này hiện chưa có xe được gán trong danh sách xe. Bạn vẫn muốn lưu biểu đồ?'
      });
    }
    if (!Array.isArray(raw.bieuDoList)) raw.bieuDoList = [];
    const newTabObj = { xn: xn || "", tuyen: tuyen || "", bieuDo: bieuDo || "", tenTab, rawData };
    const idx = raw.bieuDoList.findIndex(b => String(b.tenTab || '').trim() === String(tenTab).trim());
    if (idx >= 0) raw.bieuDoList[idx] = newTabObj;
    else raw.bieuDoList.push(newTabObj);
    await saveRawDataFast(raw);
    res.json({ success: true, message: 'Lưu biểu đồ thành công!' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.post('/api/xoa-bieu-do', verifyAdmin, async (req, res) => {
  try {
    const { tenTab } = req.body;
    const raw = await getRawData(false);
    if (!Array.isArray(raw.bieuDoList)) raw.bieuDoList = [];
    raw.bieuDoList = raw.bieuDoList.filter(b => String(b.tenTab || '').trim() !== String(tenTab).trim());
    await saveRawDataFast(raw);
    res.json({ success: true, message: 'Đã xóa biểu đồ!' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

function getFleetRosterAssignments(raw, vehicles, dateISO) {
  const rosterList = raw.xepNotList && typeof raw.xepNotList === 'object' ? raw.xepNotList : {};
  const routes = new Set(vehicles.map(vehicle => String(vehicle.maTuyen || '').trim().toUpperCase()).filter(Boolean));
  const assignments = [];

  for (const routeCode of routes) {
    const rosterKey = resolveRosterKey(rosterList, routeCode);
    const config = rosterKey && rosterList[rosterKey];
    if (!config) continue;

    const weekdayChart = findChartForRoster(raw.bieuDoList, rosterKey, config.chartTenTab || '');
    const weekdayParsed = weekdayChart
      ? parseChartSlotsFromRawData(weekdayChart.rawData)
      : { slots: [], meta: {} };
    const sundaySetting = config.sundayChartTenTab == null ? '' : String(config.sundayChartTenTab);
    const sundayChart = findSundayChartForRoster(raw.bieuDoList, rosterKey, sundaySetting, weekdayChart);
    const sundayParsed = sundayChart ? parseChartSlotsFromRawData(sundayChart.rawData) : null;

    assignments.push({
      maTuyen: routeCode,
      roster: computeXepNotByDate(config, dateISO, weekdayParsed.meta, sundayParsed)
    });
  }

  return assignments;
}

app.get('/api/tim-kiem-xe', (req, res, next) => {
  if (req.query.all === 'true') return verifyAdmin(req, res, next);
  return next();
}, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().toLowerCase();
    const isAdminRequest = req.query.all === 'true';
    const tuyenQuery = String(req.query.tuyen || '').trim().toUpperCase();
    const xnQuery = String(req.query.xn || '').trim().toLowerCase();
    const statusQuery = String(req.query.status || '').trim().toLowerCase();

    const raw = await getRawData();
    let xeList = Array.isArray(raw.xeList) ? raw.xeList : [];
    const tuyenMap = raw.tuyenList || {};

    const normalizeBks = value => String(value || '').replace(/[\s\-\.]/g, '').toLowerCase();
    const chuanHoaTuyen = str => String(str || '').toUpperCase().replace(/[^0-9A-Z]/g, '');

    if (!isAdminRequest && !q && !tuyenQuery && !xnQuery) {
      return res.json({ success: true, data: [] });
    }

    let ketQua = xeList;

    if (q) {
      const cleanQ = normalizeBks(q);
      ketQua = ketQua.filter(x => normalizeBks(x.bks).includes(cleanQ));
    }

    if (tuyenQuery) {
      const tuyenQueryNorm = chuanHoaTuyen(tuyenQuery);
      ketQua = ketQua.filter(x => chuanHoaTuyen(x.maTuyen) === tuyenQueryNorm);
    }

    if (!isAdminRequest) {
      ketQua = ketQua.filter(x => {
        const maXe = String(x.maTuyen || '').toUpperCase();
        if (maXe === 'DP') return true;
        const route = tuyenMap[maXe] || Object.values(tuyenMap).find(item => String(item.maTuyen || '').toUpperCase() === maXe);
        return !route || route.status !== 'locked';
      });
    }

    ketQua = ketQua.map(x => {
      const maXe = String(x.maTuyen || '').toUpperCase();
      const foundTuyen = tuyenMap[maXe] || Object.values(tuyenMap).find(t => String(t.maTuyen || '').toUpperCase() === maXe);
      const isDp = maXe === 'DP' || x.status === 'locked' || x.status === 'paused' || x.trangThai === 'locked';
      const item = {
        ...x,
        tenTuyen: maXe === 'DP' ? 'Bến Dự Phòng (DP)' : (foundTuyen ? foundTuyen.tenTuyen : `Tuyến ${x.maTuyen}`),
        xn: (foundTuyen && foundTuyen.xn) ? foundTuyen.xn : (x.xn || x.donVi || ''),
        soXeVd: foundTuyen ? (foundTuyen.soXeVd || 0) : 0,
        soXeKh: foundTuyen ? (foundTuyen.soXeKh || foundTuyen.soXe || 0) : 0,
        isDp
      };
      if (!isAdminRequest) {
        delete item.pendingSchedule;
        delete item.lichHen;
        delete item.history;
        delete item.updatedBy;
      }
      return item;
    });

    const xeScopedXns = isAdminRequest ? getUserScopedXns(req.adminUser) : [];
    if (xeScopedXns.length > 0) {
      ketQua = ketQua.filter(x => {
        const maXe = String(x.maTuyen || '').trim().toUpperCase();
        if (maXe === 'DP' && !x.xn && !x.donVi) return true;
        return xeScopedXns.includes(String(x.xn || '').trim());
      });
    }
    if (xnQuery) {
      ketQua = ketQua.filter(x => String(x.xn || '').trim().toLowerCase() === xnQuery);
    }

    if (statusQuery === 'active') {
      ketQua = ketQua.filter(x => !x.isDp);
    } else if (statusQuery === 'dp') {
      ketQua = ketQua.filter(x => x.isDp);
    }

    ketQua = attachRosterSlotsToVehicles(
      ketQua,
      getFleetRosterAssignments(raw, ketQua, getVietnamTodayISO())
    );

    res.json({ success: true, data: ketQua });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.post(['/api/import-xe-excel', '/api/import-danh-sach-xe'], verifyAdmin, async (req, res) => {
  try {
    const { rawText } = req.body;
    if (!rawText) return res.status(400).json({ success: false, message: 'Thiếu dữ liệu!' });
    const raw = await getRawData(false);
    if (!raw.tuyenList) raw.tuyenList = {};
    if (!Array.isArray(raw.xeList)) raw.xeList = [];
    
    const lines = rawText.split('\n');
    let currentMaTuyen = '';
    let currentTenLoTrinh = '';
    const importedCars = [];

    for (let i = 0; i < lines.length; i++) {
      const lineStr = lines[i].trim();
      if (!lineStr) continue;
      const matchTuyen = lineStr.match(/^(?:Tuyến\s+)?([0-9A-Za-z]+)\s*[:\-]\s*(.*)/i);
      if (matchTuyen) {
        currentMaTuyen = matchTuyen[1].toUpperCase();
        currentTenLoTrinh = matchTuyen[2] ? matchTuyen[2].trim() : '';
        break;
      }
    }

    if (!currentMaTuyen) {
      return res.status(400).json({ 
        success: false, 
        message: 'Không tìm thấy thông tin tuyến ở dòng tiêu đề!' 
      });
    }

    lines.forEach(line => {
      const fullLine = line.trim();
      if (!fullLine) return;

      const parts = fullLine.split(/[\t]+/).length > 1 
        ? fullLine.split(/[\t]+/).map(p => p.trim()) 
        : fullLine.split(/\s{2,}/).map(p => p.trim());
      
      const bks = parts[0] || '';
      const isBks = /^[0-9]{2}[A-Z]{1,2}[-\.]?[0-9]{3,4}[\.0-9]*$/.test(bks) || (bks.includes('-') && /\d/.test(bks) && bks.length <= 12);
      const isHeaderLine = /^[0-9A-Za-z]+\s*[:\-]\s*/.test(fullLine);

      if (isBks && !isHeaderLine) {
        importedCars.push({
          bks: bks.toUpperCase(), 
          maTuyen: currentMaTuyen, 
          nhanHieu: parts[1] || '',
          chungLoai: parts[2] || '', 
          namSx: parts[3] || '', 
          sucChua: parts[4] || '', 
          donVi: parts[5] || ''
        });
      }
    });

    if (importedCars.length > 0) {
      if (!raw.tuyenList[currentMaTuyen]) {
        let dauA = "", dauB = "";
        const loTrinhParts = currentTenLoTrinh.split('-');
        if (loTrinhParts.length >= 2) { dauA = loTrinhParts[0].trim(); dauB = loTrinhParts[1].trim(); }
        
        raw.tuyenList[currentMaTuyen] = {
          maTuyen: currentMaTuyen, 
          tenTuyen: `${currentMaTuyen}. ${currentTenLoTrinh || 'Tuyến ' + currentMaTuyen}`,
          xn: "Transerco", dauA, dauB, 
          soXeVd: 0, soXeKh: importedCars.length, soXe: importedCars.length, 
          loaiXe: importedCars[0]?.chungLoai || "", 
          sucChua: importedCars[0]?.sucChua ? importedCars[0].sucChua + " chỗ" : "", 
          status: "active"
        };
      }

      const existingMap = new Map();
      raw.xeList.forEach(x => existingMap.set(String(x.bks || '').trim().toUpperCase(), x));
      importedCars.forEach(x => existingMap.set(x.bks, x));
      raw.xeList = Array.from(existingMap.values());
    }
    
    await saveRawData(raw);
    res.json({ success: true, message: `Bóc tách và nạp thành công ${importedCars.length} xe vào tuyến ${currentMaTuyen}!` });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.post('/api/xoa-xe', verifyAdmin, async (req, res) => {
  try {
    const { bks } = req.body;
    if (!bks) return res.status(400).json({ success: false, message: 'Thiếu biển kiểm soát xe cần xóa!' });
    const raw = await getRawData(false);
    if (!Array.isArray(raw.xeList)) raw.xeList = [];
    
    const initialLen = raw.xeList.length;
    raw.xeList = raw.xeList.filter(x => String(x.bks || '').trim().toUpperCase() !== String(bks).trim().toUpperCase());
    
    if (raw.xeList.length === initialLen) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy biển số xe cần xóa!' });
    }

    await saveRawData(raw);
    res.json({ success: true, message: `Đã xóa thành công xe [${bks}] khỏi hệ thống!` });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.post('/api/dieu-chuyen-xe', verifyAdmin, async (req, res) => {
  try {
    const { bks, tuyenMoi } = req.body;
    if (!bks || !tuyenMoi) return res.status(400).json({ success: false, message: 'Thiếu thông tin điều chuyển!' });
    const raw = await getRawData(false);
    if (!Array.isArray(raw.xeList)) raw.xeList = [];
    const xe = raw.xeList.find(x => String(x.bks || '').trim().toUpperCase() === String(bks).trim().toUpperCase());
    if (!xe) return res.status(404).json({ success: false, message: 'Không tìm thấy biển kiểm soát xe!' });
    xe.maTuyen = String(tuyenMoi).trim().toUpperCase();
    await saveRawDataFast(raw);
    res.json({ success: true, message: `Đã điều chuyển xe [${bks}] sang tuyến [${tuyenMoi}] thành công!` });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.post('/api/dieu-chuyen-xe-hang-loat', verifyAdmin, async (req, res) => {
  try {
    const { bksList, tuyenMoi } = req.body;
    if (!bksList || !Array.isArray(bksList) || bksList.length === 0 || !tuyenMoi) {
      return res.status(400).json({ success: false, message: 'Dữ liệu không hợp lệ!' });
    }
    const raw = await getRawData(false);
    if (!Array.isArray(raw.xeList)) raw.xeList = [];

    const normTuyenMoi = String(tuyenMoi).trim().toUpperCase();
    const targetBksSet = new Set(bksList.map(b => String(b || '').trim().toUpperCase()));

    let count = 0;
    raw.xeList.forEach(x => {
      const normBks = String(x.bks || '').trim().toUpperCase();
      if (targetBksSet.has(normBks)) {
        x.maTuyen = normTuyenMoi;
        x.updatedAt = new Date();
        count++;
      }
    });

    await saveRawDataFast(raw);
    res.json({ success: true, message: `Đã điều chuyển thành công ${count} xe sang tuyến [${tuyenMoi}]!` });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.post('/api/admin/import-xe-hang-loat', verifyAdmin, async (req, res) => {
  try {
    if (!hasAdminPermission(req.adminUser, 'fleet.edit')) return res.status(403).json({ success: false, message: 'Không có quyền import xe.' });
    const { cars, mode, sourceTuyen } = req.body;
    if (!Array.isArray(cars) || !cars.length) return res.status(400).json({ success: false, message: 'Danh sách xe trống!' });
    const raw = await getRawData(false);
    if (!Array.isArray(raw.xeList)) raw.xeList = [];
    const normKey = b => String(b || '').replace(/[\s\-\.]/g, '').toUpperCase();
    const isTransferMode = (mode || 'transfer') === 'transfer';
    const normSrcTuyen = String(sourceTuyen || '').trim().toUpperCase();
    const touched = new Set();
    let added = 0, moved = 0, skipped = 0;

    cars.forEach(c => {
      const bks = String(c.bks || '').trim().toUpperCase();
      const bKey = normKey(bks);
      const maTuyen = String(c.maTuyen || 'DP').trim().toUpperCase() || 'DP';
      if (!bKey) { skipped++; return; }

      const existingSameDest = raw.xeList.find(x => normKey(x.bks) === bKey && (String(x.maTuyen || 'DP').trim().toUpperCase() || 'DP') === maTuyen);

      if (isTransferMode) {
        // Tim ban ghi o tuyen cu de chuyen sang tuyen moi
        let srcCandidate = null;
        if (normSrcTuyen && normSrcTuyen !== maTuyen) {
          srcCandidate = raw.xeList.find(x => normKey(x.bks) === bKey && (String(x.maTuyen || 'DP').trim().toUpperCase() || 'DP') === normSrcTuyen);
        }
        if (!srcCandidate) {
          srcCandidate = raw.xeList.find(x => normKey(x.bks) === bKey && (String(x.maTuyen || 'DP').trim().toUpperCase() || 'DP') !== maTuyen);
        }

        if (srcCandidate) {
          const oldTuyen = String(srcCandidate.maTuyen || 'DP').trim().toUpperCase() || 'DP';
          touched.add(oldTuyen);
          touched.add(maTuyen);
          if (existingSameDest) {
            // Tuyen dich da co xe nay -> cap nhat thong so va xoa ban ghi thua o tuyen cu
            if (c.donVi) existingSameDest.donVi = String(c.donVi).trim();
            if (c.chungLoai) existingSameDest.chungLoai = String(c.chungLoai).trim();
            if (c.sucChua) existingSameDest.sucChua = String(c.sucChua).trim();
            if (c.namSx) existingSameDest.namSx = String(c.namSx).trim();
            existingSameDest.updatedAt = new Date();
            raw.xeList = raw.xeList.filter(x => x !== srcCandidate);
          } else {
            srcCandidate.bks = bks;
            srcCandidate.maTuyen = maTuyen;
            if (c.donVi) srcCandidate.donVi = String(c.donVi).trim();
            if (c.chungLoai) srcCandidate.chungLoai = String(c.chungLoai).trim();
            if (c.sucChua) srcCandidate.sucChua = String(c.sucChua).trim();
            if (c.namSx) srcCandidate.namSx = String(c.namSx).trim();
            srcCandidate.updatedAt = new Date();
          }
          moved++;
          return;
        }

        if (existingSameDest) {
          skipped++;
          return;
        }
      } else {
        // Che do gan them kiem tuyen (giu nguyen tuyen cu)
        if (existingSameDest) {
          skipped++;
          return;
        }
      }

      touched.add(maTuyen);
      raw.xeList.push({
        bks,
        maTuyen,
        donVi: String(c.donVi || '').trim(),
        chungLoai: String(c.chungLoai || '').trim(),
        sucChua: String(c.sucChua || '').trim(),
        namSx: String(c.namSx || '').trim(),
        nhanHieu: '',
        updatedAt: new Date()
      });
      added++;
    });

    if (raw.tuyenList) {
      touched.forEach(k => {
        if (raw.tuyenList[k]) {
          const cnt = raw.xeList.filter(x => String(x.maTuyen || '').trim().toUpperCase() === k).length;
          raw.tuyenList[k].soXeKh = cnt;
          raw.tuyenList[k].soXe = cnt;
        }
      });
    }
    if (added > 0 || moved > 0) await saveRawData(raw);

    const partsMsg = [];
    if (moved > 0) partsMsg.push(`chuyển tuyến ${moved} xe`);
    if (added > 0) partsMsg.push(`thêm mới ${added} xe`);
    if (skipped > 0) partsMsg.push(`bỏ qua ${skipped} xe đã có ở tuyến đích`);

    res.json({
      success: (added + moved) > 0,
      message: (added + moved) > 0
        ? `Hoàn tất: ${partsMsg.join(', ')}!`
        : `Tất cả ${skipped} xe đều đã tồn tại trên tuyến đích!`
    });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.post('/api/admin/them-xe-moi', verifyAdmin, async (req, res) => {
  try {
    if (!hasAdminPermission(req.adminUser, 'fleet.edit')) return res.status(403).json({ success: false, message: 'Không có quyền thêm xe.' });
    const { bks, maTuyen, donVi, chungLoai, sucChua, namSx } = req.body;
    const normBks = String(bks || '').trim().toUpperCase();
    const normTuyen = String(maTuyen || 'DP').trim().toUpperCase() || 'DP';
    if (!normBks) return res.status(400).json({ success: false, message: 'Thiếu biển kiểm soát!' });
    const raw = await getRawData(false);
    if (!Array.isArray(raw.xeList)) raw.xeList = [];
    if (raw.xeList.some(x => String(x.bks || '').trim().toUpperCase() === normBks && String(x.maTuyen || 'DP').trim().toUpperCase() === normTuyen)) {
      return res.status(400).json({ success: false, message: `Biển số [${normBks}] đã tồn tại trên tuyến [${normTuyen}]!` });
    }
    raw.xeList.push({ bks: normBks, maTuyen: normTuyen, donVi: String(donVi || '').trim(), chungLoai: String(chungLoai || '').trim(), sucChua: String(sucChua || '').trim(), namSx: String(namSx || '').trim(), nhanHieu: '', updatedAt: new Date() });
    if (raw.tuyenList && raw.tuyenList[normTuyen]) {
      const c = raw.xeList.filter(x => String(x.maTuyen || '').trim().toUpperCase() === normTuyen).length;
      raw.tuyenList[normTuyen].soXeKh = c; raw.tuyenList[normTuyen].soXe = c;
    }
    await saveRawData(raw);
    res.json({ success: true, message: `Đã thêm xe [${normBks}] vào tuyến [${normTuyen}]!` });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.post('/api/admin/sua-xe-hang-loat', verifyAdmin, async (req, res) => {
  try {
    const { bksList, newBks, maTuyen, donVi, chungLoai, sucChua, namSx } = req.body;
    if (!Array.isArray(bksList) || !bksList.length) return res.status(400).json({ success: false, message: 'Chưa chọn xe!' });
    const canEdit = hasAdminPermission(req.adminUser, 'fleet.edit');
    const canTrans = hasAdminPermission(req.adminUser, 'fleet.transfer');
    const onlyTrans = maTuyen && !newBks && !donVi && !chungLoai && !sucChua && !namSx;
    if (!canEdit && !(onlyTrans && canTrans)) return res.status(403).json({ success: false, message: 'Không có quyền sửa đội xe.' });
    const raw = await getRawData(false);
    if (!Array.isArray(raw.xeList)) raw.xeList = [];
    const targetSet = new Set(bksList.map(b => String(b || '').trim().toUpperCase()));
    const normNewBks = String(newBks || '').trim().toUpperCase();
    if (bksList.length === 1 && normNewBks && !targetSet.has(normNewBks) && raw.xeList.some(x => String(x.bks || '').trim().toUpperCase() === normNewBks)) {
      return res.status(400).json({ success: false, message: `Biển số [${normNewBks}] đã tồn tại!` });
    }
    let count = 0;
    raw.xeList.forEach(x => {
      if (req._isMatchedXe ? !req._isMatchedXe(x) : !targetSet.has(String(x.bks || '').trim().toUpperCase())) return;
      if (bksList.length === 1 && normNewBks) x.bks = normNewBks;
      if (maTuyen && String(maTuyen).trim()) x.maTuyen = String(maTuyen).trim().toUpperCase();
      if (donVi !== undefined && String(donVi).trim() !== '') x.donVi = String(donVi).trim();
      if (chungLoai !== undefined && String(chungLoai).trim() !== '') { x.chungLoai = String(chungLoai).trim(); x.nhanHieu = ''; }
      if (sucChua !== undefined && String(sucChua).trim() !== '') x.sucChua = String(sucChua).trim();
      if (namSx !== undefined && String(namSx).trim() !== '') x.namSx = String(namSx).trim();
      x.updatedAt = new Date(); count++;
    });
    if (raw.tuyenList) {
      Object.keys(raw.tuyenList).forEach(k => {
        const c = raw.xeList.filter(x => String(x.maTuyen || '').trim().toUpperCase() === k).length;
        raw.tuyenList[k].soXeKh = c; raw.tuyenList[k].soXe = c;
      });
    }
    await saveRawData(raw);
    res.json({ success: true, message: `Đã cập nhật thành công ${count} xe!` });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.post('/api/admin/xoa-xe-hang-loat', verifyAdmin, async (req, res) => {
  try {
    if (!hasAdminPermission(req.adminUser, 'fleet.edit')) return res.status(403).json({ success: false, message: 'Không có quyền xóa xe.' });
    const { items, bksList } = req.body;
    const pairList = Array.isArray(items) && items.length
      ? items.map(it => ({ bks: String(it.bks || '').trim().toUpperCase(), maTuyen: String(it.maTuyen || '').trim().toUpperCase() })).filter(it => it.bks)
      : (Array.isArray(bksList) ? bksList.map(b => ({ bks: String(b || '').trim().toUpperCase(), maTuyen: '' })).filter(it => it.bks) : []);
    if (!pairList.length) return res.status(400).json({ success: false, message: 'Chưa chọn xe!' });
    const raw = await getRawData(false);
    if (!Array.isArray(raw.xeList)) raw.xeList = [];
    const oldLen = raw.xeList.length;
    raw.xeList = raw.xeList.filter(x => {
      const xb = String(x.bks || '').trim().toUpperCase();
      const xt = String(x.maTuyen || 'DP').trim().toUpperCase();
      return !pairList.some(p => p.bks === xb && (!p.maTuyen || p.maTuyen === xt));
    });
    if (raw.tuyenList) {
      Object.keys(raw.tuyenList).forEach(k => {
        const c = raw.xeList.filter(x => String(x.maTuyen || '').trim().toUpperCase() === k).length;
        raw.tuyenList[k].soXeKh = c; raw.tuyenList[k].soXe = c;
      });
    }
    await saveRawData(raw);
    res.json({ success: true, message: `Đã xóa thành công ${oldLen - raw.xeList.length} xe!` });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});


// --- XẾP NỐT CHẠY XE XOAY VÒNG ---
function normRouteCodeForRoster(val) {
  return String(val || '').trim().toUpperCase();
}

function extractRosterRoutePrefix(val) {
  var s = String(val || '').trim().toUpperCase();
  var m = s.match(/^([A-Z0-9]+)/);
  return m ? m[1] : s;
}

function stripLeadingZeroCode(val) {
  var s = String(val || '').trim().toUpperCase();
  var m = s.match(/^0*(\d+)([A-Z]*)$/);
  return m ? (m[1] + m[2]) : s;
}

function resolveRosterKey(xepNotList, rawVal) {
  if (!xepNotList || typeof xepNotList !== 'object') return null;
  var full = normRouteCodeForRoster(rawVal);
  if (full && xepNotList[full]) return full;
  var prefix = extractRosterRoutePrefix(full);
  if (prefix && xepNotList[prefix]) return prefix;
  var stripped = stripLeadingZeroCode(prefix);
  var keys = Object.keys(xepNotList);
  for (var i = 0; i < keys.length; i++) {
    if (stripLeadingZeroCode(extractRosterRoutePrefix(keys[i])) === stripped) return keys[i];
  }
  return prefix || full;
}

function isRestRosterLabel(label) {
  return /ngh[iỉ]|ra\s*b[ảa]ng|d[uự]\s*ph[oò]ng|\bdp\b|\btr[uự]c\b|\boff\b/i.test(String(label || ''));
}

function normalizeRosterSlotLabel(label) {
  var s = String(label || '').trim();
  if (/\btr[uự]c\b/i.test(s)) return 'Trực';
  if (/ngh[iỉ]|ra\s*b[ảa]ng|d[uự]\s*ph[oò]ng|\bdp\b|\boff\b/i.test(s)) return 'Nghỉ / Ra bảng';
  var m = s.match(/^(?:n[ốo]t\s*)?(\d{1,3})$/i);
  if (m) return 'Nốt ' + parseInt(m[1], 10);
  return s;
}

function isSundayChartDoc(chart) {
  if (!chart) return false;
  var nfc = function(s) { var t = String(s == null ? '' : s); return t.normalize ? t.normalize('NFC') : t; };
  var bd = nfc(chart.bieuDo);
  var tt = nfc(chart.tenTab);
  if (/ch[ủu]\s*nh[ậa]t|\bcn\b/i.test(bd) || /\(\s*CN\b|\bCN\s*[,)]|\bch[ủu]\s*nh[ậa]t\b/i.test(tt)) {
    return true;
  }
  var rows = Array.isArray(chart.rawData) ? chart.rawData : [];
  for (var i = 0; i < Math.min(rows.length, 3); i++) {
    var line = nfc(Array.isArray(rows[i]) ? rows[i].join(' ') : rows[i]);
    if (/[áa]p\s*d[ụu]ng[^.\n]{0,30}ch[ủu]\s*nh[ậa]t/i.test(line) && !/ng[àa]y\s*th[uư][ờo]ng|c[áa]c\s*ng[àa]y/i.test(line)) {
      return true;
    }
  }
  return false;
}

function isAllWeekChartDoc(chart) {
  if (!chart) return false;
  var nfc = function(s) { var t = String(s == null ? '' : s); return t.normalize ? t.normalize('NFC') : t; };
  if (/c[ảa]\s*tu[ầa]n/i.test(nfc(chart.bieuDo))) return true;
  var rows = Array.isArray(chart.rawData) ? chart.rawData : [];
  for (var i = 0; i < Math.min(rows.length, 3); i++) {
    var line = nfc(Array.isArray(rows[i]) ? rows[i].join(' ') : rows[i]);
    if (/c[áa]c\s*ng[àa]y\s*trong\s*tu[ầa]n|c[ảa]\s*tu[ầa]n/i.test(line)) return true;
  }
  return false;
}

function isWeekdayOnlyChartDoc(chart) {
  if (!chart) return false;
  var nfc = function(s) { var t = String(s == null ? '' : s); return t.normalize ? t.normalize('NFC') : t; };
  var meta = nfc(chart.bieuDo) + ' ' + nfc(chart.tenTab);
  if (/ng[àa]y\s*th[uư][ờo]ng|t2\s*[-–]\s*t7|\b2\s*[-–]\s*7\b|th[ứu]\s*2[^.\n]{0,12}th[ứu]\s*7/i.test(meta)) return true;
  var rows = Array.isArray(chart.rawData) ? chart.rawData : [];
  for (var i = 0; i < Math.min(rows.length, 3); i++) {
    var line = nfc(Array.isArray(rows[i]) ? rows[i].join(' ') : rows[i]);
    if (/ng[àa]y\s*th[uư][ờo]ng|th[ứu]\s*2[^.\n]{0,12}th[ứu]\s*7|t2\s*[-–]\s*t7/i.test(line)) return true;
  }
  return false;
}

function isSundayISO(dateISO) {
  var d = new Date(dateISO + 'T12:00:00+07:00');
  return !isNaN(d.getTime()) && d.getUTCDay() === 0;
}

function extractDateScoreFromText(txt) {
  var s = String(txt || '');
  var re = /(\d{1,2})\s*[./-]\s*(\d{1,2})\s*[./-]\s*(\d{2,4})/g;
  var m;
  while ((m = re.exec(s)) !== null) {
    var dd = parseInt(m[1], 10);
    var mm = parseInt(m[2], 10);
    var yy = parseInt(m[3], 10);
    if (yy < 100) yy += 2000;
    if (dd >= 1 && dd <= 31 && mm >= 1 && mm <= 12 && yy >= 2000 && yy <= 2100) {
      return yy * 10000 + mm * 100 + dd;
    }
  }
  return 0;
}

function extractChartDateScore(chart) {
  if (!chart) return 0;
  var sc = extractDateScoreFromText(chart.bieuDo);
  if (sc > 0) return sc;
  sc = extractDateScoreFromText(chart.tenTab);
  if (sc > 0) return sc;
  var rows = Array.isArray(chart.rawData) ? chart.rawData : [];
  for (var i = 0; i < Math.min(rows.length, 5); i++) {
    var line = Array.isArray(rows[i]) ? rows[i].join(' ') : String(rows[i] || '');
    if (/ng[àa]y|th[uự]c\s*hi[ệe]n|[áa]p\s*d[ụu]ng/i.test(line)) {
      sc = extractDateScoreFromText(line);
      if (sc > 0) return sc;
    }
  }
  return 0;
}

function matchChartsByRoute(bieuDoList, maTuyen) {
  var list = Array.isArray(bieuDoList) ? bieuDoList : [];
  var target = extractRosterRoutePrefix(maTuyen);
  var targetStripped = stripLeadingZeroCode(target);
  var matched = list.filter(function(b) {
    return b && b.tuyen && extractRosterRoutePrefix(b.tuyen) === target;
  });
  if (matched.length === 0) {
    matched = list.filter(function(b) {
      return b && b.tuyen && stripLeadingZeroCode(extractRosterRoutePrefix(b.tuyen)) === targetStripped;
    });
  }
  return matched;
}

function sortChartsNewestFirst(charts) {
  if (!Array.isArray(charts)) return [];
  return charts.map(function(c, idx) {
    return { c: c, idx: idx, score: extractChartDateScore(c) };
  }).sort(function(a, b) {
    if (b.score !== a.score) return b.score - a.score;
    var aPref = /ng[àa]y\s*th[uư][ờo]ng|c[ảa]\s*tu[ầa]n/i.test(String((a.c && a.c.bieuDo) || '')) ? 1 : 0;
    var bPref = /ng[àa]y\s*th[uư][ờo]ng|c[ảa]\s*tu[ầa]n/i.test(String((b.c && b.c.bieuDo) || '')) ? 1 : 0;
    if (bPref !== aPref) return bPref - aPref;
    return b.idx - a.idx;
  }).map(function(x) { return x.c; });
}

function pickLatestChart(charts) {
  var sorted = sortChartsNewestFirst(charts);
  return sorted.length > 0 ? sorted[0] : null;
}

function parseChartSlotsFromRawData(rawData) {
  var rows = Array.isArray(rawData) ? rawData : [];
  if (rows.length === 0) return { slots: [], meta: {}, source: 'empty' };

  function normCell(v) {
    var s = String(v == null ? '' : v);
    return s.normalize ? s.normalize('NFC') : s;
  }

  var slotCol = -1;
  var luotCol = -1;
  var headerRow = -1;
  var bestScore = 0;

  for (var r = 0; r < Math.min(rows.length, 20); r++) {
    var row = rows[r];
    if (!Array.isArray(row)) continue;
    var hasHeaderHint = row.some(function(x) {
      var u = normCell(x).toUpperCase();
      return /Đ[ẦA]U\s*A|GI[ỜO]|XU[ẤA]T\s*B[ẾE]N|V[ỀE]\s*B[ẾE]N|L[ƯU][ỢO]T/.test(u);
    });
    for (var c = 0; c < Math.min(row.length, 6); c++) {
      var cell = normCell(row[c]).replace(/\s+/g, ' ').trim().toUpperCase();
      if (!cell) continue;
      var prio = 0;
      if (/^(N[ỐO]T|S[ỐO]\s*N[ỐO]T|N[ỐO]T\s*HO[ẠA]T\s*Đ[ỘO]NG|N[ỐO]T\s*XE|M[ÃA]\s*N[ỐO]T)$/.test(cell)) {
        prio = 3;
      } else if (/^(XE|S[ỐO]\s*XE|XE\s*S[ỐO]|T[ÀA]I|S[ỐO]\s*T[ÀA]I|CA|B[ẢA]NG)$/.test(cell)) {
        prio = 2;
      } else if (/^(STT|TT)$/.test(cell)) {
        prio = 1;
      }
      if (prio === 0) continue;
      var score = prio * 10 + (hasHeaderHint ? 5 : 0);
      if (score > bestScore) {
        bestScore = score;
        slotCol = c;
        headerRow = r;
        luotCol = -1;
        for (var lc = slotCol + 1; lc < row.length; lc++) {
          var lh = normCell(row[lc]).replace(/\s+/g, ' ').trim().toUpperCase();
          if (/^(?:S[ỐO]\s*|T[ỔO]NG\s*)?L[ƯU][ỢO]T(?:\s*\/\s*NG[ÀA]Y|\s*XE)?$/.test(lh)) {
            luotCol = lc;
            break;
          }
        }
        if (bestScore === 35) break;
      }
    }
    if (bestScore === 35) break;
  }

  function minsToHHMM(m) {
    var hh = Math.floor(m / 60);
    var mm = m % 60;
    return (hh < 10 ? '0' : '') + hh + ':' + (mm < 10 ? '0' : '') + mm;
  }

  function extractTimesFromCell(val) {
    var out = [];
    if (typeof val === 'number' && isFinite(val) && val > 0 && val < 1) {
      var mins = Math.round(val * 1440);
      if (mins >= 0 && mins <= 1440) out.push(mins);
      return out;
    }
    var txt = normCell(val).trim();
    if (!txt) return out;
    var reTime = /\b(\d{1,2})\s*[:hH]\s*(\d{2})\b/g;
    var tm;
    while ((tm = reTime.exec(txt)) !== null) {
      var hh = parseInt(tm[1], 10);
      var mm = parseInt(tm[2], 10);
      if ((hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) || (hh === 24 && mm === 0)) {
        out.push(hh * 60 + mm);
      }
    }
    return out;
  }

  var slotOrder = [];
  var meta = {};
  if (headerRow !== -1) {
    var currentKey = null;
    for (var i = headerRow + 1; i < rows.length; i++) {
      var rw = rows[i];
      if (!Array.isArray(rw)) continue;
      var firstText = normCell(rw[0]).trim();
      var slotCell = normCell(rw[slotCol]).replace(/\s+/g, ' ').trim();
      if (/^t[ổo]ng(?:\s+(?:l[ưu][ợo]t|c[ộo]ng|s[ốo]|xe))?\s*:?$/i.test(firstText) ||
          /^t[ổo]ng(?:\s+(?:l[ưu][ợo]t|c[ộo]ng|s[ốo]|xe))?\s*:?$/i.test(slotCell)) {
        break;
      }

      var mSlot = slotCell.match(/^(?:(?:n[ốo]t|xe|t[àa]i)\s*)?0*(\d{1,3})(?:\s*[.\)]|\s*\([^)]*\))?$/i);
      if (mSlot && !/:\d{2}/.test(slotCell)) {
        var num = parseInt(mSlot[1], 10);
        if (num > 0 && num <= 200) {
          currentKey = 'Nốt ' + num;
          if (!meta[currentKey]) {
            slotOrder.push(num);
            meta[currentKey] = { minM: Infinity, maxM: -1, luot: '' };
          }
          if (luotCol !== -1) {
            var lVal = normCell(rw[luotCol]).trim();
            if (/^\d{1,3}$/.test(lVal)) meta[currentKey].luot = lVal;
          }
        }
      }

      if (currentKey && meta[currentKey]) {
        for (var col = slotCol + 1; col < rw.length; col++) {
          if (col === luotCol) continue;
          var times = extractTimesFromCell(rw[col]);
          for (var ti = 0; ti < times.length; ti++) {
            var total = times[ti];
            if (total < meta[currentKey].minM) meta[currentKey].minM = total;
            if (total > meta[currentKey].maxM) meta[currentKey].maxM = total;
          }
        }
      }
    }
  }

  if (slotOrder.length > 0) {
    slotOrder.sort(function(a, b) { return a - b; });
    var uniqueNums = [];
    var seenN = {};
    slotOrder.forEach(function(n) {
      if (!seenN[n]) { seenN[n] = true; uniqueNums.push(n); }
    });
    var finalMeta = {};
    var slots = uniqueNums.map(function(n) {
      var k = 'Nốt ' + n;
      var info = meta[k] || {};
      var hasTime = info.maxM >= 0 && info.minM < Infinity;
      var start = hasTime ? minsToHHMM(info.minM) : '';
      var end = hasTime ? minsToHHMM(info.maxM) : '';
      finalMeta[k] = {
        start: start,
        end: end,
        timeRange: hasTime ? (start + ' – ' + end) : '',
        luot: info.luot || ''
      };
      return k;
    });
    return { slots: slots, meta: finalMeta, source: 'table' };
  }

  for (var h = 0; h < Math.min(rows.length, 6); h++) {
    var joined = normCell(Array.isArray(rows[h]) ? rows[h].join(' ') : rows[h]).toUpperCase();
    var mXe = joined.match(/HO[ẠA]T\s*Đ[ỘO]NG[^\d]{0,12}(\d+)(?:\s*\/\s*\d+)?\s*XE/);
    if (mXe) {
      var cnt = parseInt(mXe[1], 10);
      if (cnt > 0 && cnt <= 200) {
        var arr = [];
        for (var k = 1; k <= cnt; k++) arr.push('Nốt ' + k);
        return { slots: arr, meta: {}, source: 'header' };
      }
    }
  }
  return { slots: [], meta: {}, source: 'none' };
}

function findChartForRoster(bieuDoList, maTuyen, chartTenTab) {
  var list = Array.isArray(bieuDoList) ? bieuDoList : [];
  if (chartTenTab && chartTenTab !== '__AUTO__') {
    var exact = list.find(function(b) { return b && b.tenTab === chartTenTab; });
    if (exact) return exact;
  }
  var matched = matchChartsByRoute(list, maTuyen);
  if (matched.length === 0) return null;
  var weekdays = matched.filter(function(b) { return !isSundayChartDoc(b); });
  return pickLatestChart(weekdays.length > 0 ? weekdays : matched);
}

function findSundayChartForRoster(bieuDoList, maTuyen, sundayChartTenTab, weekdayChart) {
  if (sundayChartTenTab === '__NONE__') return null;
  var list = Array.isArray(bieuDoList) ? bieuDoList : [];
  if (sundayChartTenTab && sundayChartTenTab !== '__AUTO__') {
    var exact = list.find(function(b) { return b && b.tenTab === sundayChartTenTab; });
    if (exact) return exact;
  }
  var matched = matchChartsByRoute(list, maTuyen).filter(isSundayChartDoc);
  var latestSun = pickLatestChart(matched);
  if (!latestSun) return null;
  if (weekdayChart) {
    var wkScore = extractChartDateScore(weekdayChart);
    var sunScore = extractChartDateScore(latestSun);
    if (isAllWeekChartDoc(weekdayChart) && wkScore > sunScore) return null;
    if (wkScore > 0 && sunScore > 0 && sunScore < wkScore && !isWeekdayOnlyChartDoc(weekdayChart)) {
      return null;
    }
  }
  return latestSun;
}

function computeXepNotByDate(cfg, targetDateISO, weekdayMeta, sundayParsed) {
  if (!cfg || !Array.isArray(cfg.pattern) || !Array.isArray(cfg.vehicles)) return [];
  var n = cfg.pattern.length;
  if (n === 0 || n !== cfg.vehicles.length) return [];

  var baseISO = parseDateToISO(cfg.baseDate || getVietnamTodayISO());
  var dTarget = new Date(targetDateISO + 'T00:00:00+07:00');
  var dBase = new Date(baseISO + 'T00:00:00+07:00');
  var diffDays = Math.round((dTarget - dBase) / 86400000);
  // Chi xoay vong cac dong da chon vi tri (Not / Nghi / Truc), bo qua dong trong
  if (Array.isArray(cfg.pattern) && Array.isArray(cfg.vehicles)) {
    var _ap = [], _av = [];
    for (var _k = 0; _k < cfg.pattern.length; _k++) {
      var _sl = normalizeRosterSlotLabel(cfg.pattern[_k] || '');
      if (_sl) { _ap.push(cfg.pattern[_k]); _av.push(cfg.vehicles[_k] || ''); }
    }
    if (_ap.length > 0 && _ap.length < cfg.pattern.length) {
      cfg = Object.assign({}, cfg, { pattern: _ap, vehicles: _av });
      if (typeof pattern !== 'undefined') pattern = _ap;
      if (typeof vehicles !== 'undefined') vehicles = _av;
      if (typeof n !== 'undefined') n = _ap.length;
    }
  }
  var meta = weekdayMeta || {};

  var isSun = isSundayISO(targetDateISO);
  var applySun = isSun && sundayParsed && Array.isArray(sundayParsed.slots) && sundayParsed.slots.length > 0;
  var sunSet = {};
  if (applySun) {
    sundayParsed.slots.forEach(function(s) { sunSet[s] = true; });
  }

  var result = cfg.pattern.map(function(rawSlot, i) {
    var vehicleIdx = ((i - diffDays) % n + n) % n;
    var v = String(cfg.vehicles[vehicleIdx] || '').trim();
    var baseLabel = normalizeRosterSlotLabel(rawSlot);
    var isRest = isRestRosterLabel(baseLabel);

    var displaySlot = baseLabel;
    var isSundayRest = false;
    var info = meta[baseLabel] || {};

    if (applySun && !isRest) {
      if (sunSet[baseLabel]) {
        info = (sundayParsed.meta && sundayParsed.meta[baseLabel]) || {};
      } else {
        displaySlot = 'Nghỉ tuần';
        isSundayRest = true;
        info = {};
      }
    }

    return {
      slotIndex: i,
      slot: displaySlot,
      originalSlot: baseLabel,
      isSundayRest: isSundayRest,
      vehicle: v,
      originalVehicle: v,
      isOverride: false,
      timeRange: info.timeRange || '',
      start: info.start || '',
      end: info.end || '',
      luot: info.luot || ''
    };
  });

  var dayOverrides = (cfg.overrides && Array.isArray(cfg.overrides[targetDateISO]))
    ? cfg.overrides[targetDateISO]
    : [];
  dayOverrides.forEach(function(ov) {
    var idx = -1;
    if (Number.isInteger(ov.slotIndex) && ov.slotIndex >= 0 && ov.slotIndex < result.length) {
      idx = ov.slotIndex;
    } else if (ov.slot) {
      var ovNorm = normalizeRosterSlotLabel(ov.slot);
      idx = result.findIndex(function(r) { return r.originalSlot === ovNorm; });
    }
    if (idx !== -1) {
      result[idx].vehicle = String(ov.vehicle || '').trim();
      result[idx].isOverride = true;
    }
  });

  return result;
}

function checkRosterXnScope(req, raw, maTuyen) {
  if (typeof isRequestWithinUserXns !== 'function' || !req.adminUser) return { ok: true };
  var fakeReq = { method: 'POST', body: { maTuyen: maTuyen, tuyen: maTuyen } };
  return isRequestWithinUserXns(fakeReq, req.adminUser, raw);
}

// 1. Public: Tra cuu xep not theo tuyen & ngay (ho tro tu dong lich Chu nhat -> Nghi tuan)
// Cache nhe trong RAM 30s cho tra cuu xep not de tranh keo main_data lien tuc tu MongoDB
var _rosterMainDataCache = { ts: 0, raw: null };
async function getCachedMainDataForRoster() {
  var now = Date.now();
  if (_rosterMainDataCache.raw && (now - _rosterMainDataCache.ts < 30000)) {
    return _rosterMainDataCache.raw;
  }
  var doc = await BusModel.findOne(
    { key: 'main_data' },
    { 'data.xepNotList': 1, 'data.bieuDoList': 1 }
  ).lean();
  var raw = (doc && doc.data) ? doc.data : {};
  _rosterMainDataCache = { ts: now, raw: raw };
  return raw;
}
app.get('/api/xep-not', async function(req, res) {
  try {
    var qTuyen = normRouteCodeForRoster(req.query.tuyen || req.query.maTuyen || '');
    var dateISO = parseDateToISO(req.query.date || getVietnamTodayISO());
    if (!qTuyen) return res.status(400).json({ success: false, error: 'Thiếu mã tuyến' });

    var raw = await getCachedMainDataForRoster();
    var list = (raw.xepNotList && typeof raw.xepNotList === 'object') ? raw.xepNotList : {};
    var key = resolveRosterKey(list, qTuyen);
    var cfg = key ? list[key] : null;
    if (!cfg) {
      return res.json({ success: true, tuyen: key || qTuyen, date: dateISO, configured: false, roster: [] });
    }

    var weekdayChart = findChartForRoster(raw.bieuDoList, key, cfg.chartTenTab || '');
    var weekdayParsed = weekdayChart ? parseChartSlotsFromRawData(weekdayChart.rawData) : { slots: [], meta: {} };

    var sundaySetting = (cfg.sundayChartTenTab !== undefined && cfg.sundayChartTenTab !== null) ? String(cfg.sundayChartTenTab) : '';
    var sundayChart = findSundayChartForRoster(raw.bieuDoList, key, sundaySetting, weekdayChart);
    var sundayParsed = sundayChart ? parseChartSlotsFromRawData(sundayChart.rawData) : null;

    var isSun = isSundayISO(dateISO);
    var isSunApplied = isSun && sundayParsed && sundayParsed.slots.length > 0;
    var roster = computeXepNotByDate(cfg, dateISO, weekdayParsed.meta, sundayParsed);
    var sunRestCount = roster.filter(function(r) { return r.isSundayRest; }).length;

    return res.json({
      success: true,
      tuyen: key,
      date: dateISO,
      isSunday: isSun,
      isSundaySchedule: isSunApplied,
      activeChartUsed: isSunApplied ? sundayChart.tenTab : (cfg.chartTenTab || (weekdayChart ? weekdayChart.tenTab : '')),
      sundaySlotCount: sundayParsed ? sundayParsed.slots.length : 0,
      sundayRestCount: sunRestCount,
      configured: true,
      baseDate: cfg.baseDate,
      chartTenTab: (cfg.chartTenTab && cfg.chartTenTab !== '__AUTO__') ? cfg.chartTenTab : '',
      resolvedChartTenTab: weekdayChart ? weekdayChart.tenTab : '',
      isAutoChart: !cfg.chartTenTab || cfg.chartTenTab === '__AUTO__',
      isAutoSundayChart: !sundaySetting || sundaySetting === '__AUTO__',
      sundayChartTenTab: sundaySetting,
      resolvedSundayChartTenTab: sundayChart ? sundayChart.tenTab : '',
      pattern: cfg.pattern.map(normalizeRosterSlotLabel),
      vehicles: cfg.vehicles,
      slotMeta: weekdayParsed.meta,
      dayOverrides: (cfg.overrides && Array.isArray(cfg.overrides[dateISO])) ? cfg.overrides[dateISO] : [],
      roster: roster
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 2. Admin: Danh sach cac tuyen da cau hinh xep not
app.get('/api/admin/xep-not-tong-hop', verifyAdmin, async function(req, res) {
  try {
    var doc = await BusModel.findOne({ key: 'main_data' }).lean();
    var raw = (doc && doc.data) ? doc.data : {};
    var list = (raw.xepNotList && typeof raw.xepNotList === 'object') ? raw.xepNotList : {};
    var items = Object.keys(list).sort().map(function(ma) {
      var cfg = list[ma] || {};
      return {
        maTuyen: ma,
        baseDate: cfg.baseDate || '',
        chartTenTab: cfg.chartTenTab || '',
        sundayChartTenTab: cfg.sundayChartTenTab || '',
        count: Array.isArray(cfg.pattern) ? cfg.pattern.length : 0,
        overrideDays: cfg.overrides ? Object.keys(cfg.overrides).filter(function(d) { return Array.isArray(cfg.overrides[d]) && cfg.overrides[d].length > 0; }).length : 0
      };
    });
    var _xnAllowed = getAllowedXns(req.adminUser);
    if (_xnAllowed.length > 0 && raw.tuyenList && typeof raw.tuyenList === 'object') {
      var _tKeys = Object.keys(raw.tuyenList);
      items = items.filter(function(it) {
        var _c = String((it && it.maTuyen) || '').trim().toUpperCase();
        var _mk = raw.tuyenList[_c] ? _c : _tKeys.find(function(k) {
          var _info = raw.tuyenList[k];
          return _info && String(_info.maTuyen || k).trim().toUpperCase() === _c;
        });
        var _xn = (_mk && raw.tuyenList[_mk]) ? raw.tuyenList[_mk].xn : '';
        return canAccessXn(req.adminUser, _xn);
      });
    }
    return res.json({ success: true, items: items });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 3. Admin: Luu cau hinh xep not goc cho tuyen (khoa chat theo bieu do ngay thuong + tuy chon bieu do CN)
app.post('/api/admin/luu-xep-not', verifyAdmin, async function(req, res) {
  try {
    var maTuyen = normRouteCodeForRoster(req.body.maTuyen || req.body.tuyen || '');
    var baseDate = parseDateToISO(req.body.baseDate || getVietnamTodayISO());
    var chartTenTab = String(req.body.chartTenTab || '').trim();
    var sundayChartTenTab = (req.body.sundayChartTenTab !== undefined && req.body.sundayChartTenTab !== null)
      ? String(req.body.sundayChartTenTab).trim()
      : '';
    var pattern = Array.isArray(req.body.pattern) ? req.body.pattern.map(normalizeRosterSlotLabel) : [];
    var vehicles = Array.isArray(req.body.vehicles) ? req.body.vehicles.map(function(x) { return String(x || '').trim(); }) : [];

    if (!maTuyen) return res.status(400).json({ success: false, error: 'Thiếu mã tuyến' });
    if (pattern.length === 0 || pattern.length !== vehicles.length) {
      return res.status(400).json({ success: false, error: 'Số dòng vị trí phải bằng số biển số xe đã chọn' });
    }
    if (pattern.some(function(s) { return !s; }) || vehicles.some(function(v) { return !v; })) {
/* ALLOW_EMPTY_POS */
    }

    var seenVeh = {};
    for (var vi = 0; vi < vehicles.length; vi++) {
      var vk = vehicles[vi].toUpperCase();
      if (vk && seenVeh[vk]) return res.status(400).json({ success: false, error: 'Biển số bị chọn trùng trong vòng: ' + vehicles[vi] });
      seenVeh[vk] = true;
    }

    var seenActive = {};
    var activeCount = 0;
    for (var pi = 0; pi < pattern.length; pi++) {
      var sl = pattern[pi];
      if (!isRestRosterLabel(sl)) {
        if (!/^Nốt \d+$/.test(sl)) {
          return res.status(400).json({ success: false, error: 'Vị trí không hợp lệ: ' + sl });
        }
        if (seenActive[sl]) {
          return res.status(400).json({ success: false, error: 'Bị trùng nốt chạy: ' + sl });
        }
        seenActive[sl] = true;
        activeCount++;
      } else if (sl !== 'Nghỉ / Ra bảng' && sl !== 'Trực') {
        return res.status(400).json({ success: false, error: 'Loại nghỉ không hợp lệ: ' + sl });
      }
    }

    var doc = await BusModel.findOne({ key: 'main_data' });
    if (!doc) return res.status(404).json({ success: false, error: 'Không tìm thấy main_data' });
    var raw = doc.data || {};
    var scope = checkRosterXnScope(req, raw, maTuyen);
    if (!scope.ok) return res.status(403).json({ success: false, error: scope.message });

    if (chartTenTab === '__AUTO__') chartTenTab = '';
    if (sundayChartTenTab === '__AUTO__') sundayChartTenTab = '';
    var chartDoc = findChartForRoster(raw.bieuDoList, maTuyen, chartTenTab);
    if (chartDoc) {
      var parsed = parseChartSlotsFromRawData(chartDoc.rawData);
      if (parsed.slots.length > 0 && activeCount !== parsed.slots.length) {
        return res.status(400).json({
          success: false,
          error: 'Biểu đồ [' + chartDoc.tenTab + '] có đúng ' + parsed.slots.length + ' nốt chạy, hiện tại đang có ' + activeCount + ' nốt!'
        });
      }
      for (var si = 0; si < parsed.slots.length; si++) {
        if (!seenActive[parsed.slots[si]]) {
          return res.status(400).json({
            success: false,
            error: 'Thiếu vị trí ' + parsed.slots[si] + ' theo biểu đồ [' + chartDoc.tenTab + ']!'
          });
        }
      }
    }

    if (!raw.xepNotList || typeof raw.xepNotList !== 'object') raw.xepNotList = {};
    var oldOverrides = (!req.body.clearOverrides && raw.xepNotList[maTuyen] && raw.xepNotList[maTuyen].overrides)
      ? raw.xepNotList[maTuyen].overrides
      : {};
    raw.xepNotList[maTuyen] = {
      baseDate: baseDate,
      chartTenTab: chartTenTab,
      sundayChartTenTab: sundayChartTenTab,
      pattern: pattern,
      vehicles: vehicles,
      overrides: oldOverrides
    };

    doc.data = raw;
    doc.markModified('data');
    await doc.save();
    clearCache();

    var sunChart = findSundayChartForRoster(raw.bieuDoList, maTuyen, sundayChartTenTab, chartDoc);
    var sunParsed = sunChart ? parseChartSlotsFromRawData(sunChart.rawData) : null;
    var sunMsg = (sunParsed && sunParsed.slots.length > 0)
      ? (' | Lịch CN: ' + sunParsed.slots.length + ' nốt (nốt dư tự Nghỉ tuần)')
      : '';

    return res.json({
      ok: true,
      success: true,
      tuyen: maTuyen,
      baseDate: baseDate,
      chartTenTab: chartTenTab,
      sundayChartTenTab: sundayChartTenTab,
      count: pattern.length,
      message: 'Đã lưu xếp nốt tuyến ' + maTuyen + ' (' + activeCount + ' nốt + ' + (pattern.length - activeCount) + ' nghỉ/trực)' + sunMsg + '!'
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 4. Admin: Doi not nong cho 1 ngay (neo theo slotIndex de khong lech voi Nghi tuan / Nghi trung ten)
app.post('/api/admin/doi-not-nong', verifyAdmin, async function(req, res) {
  try {
    var maTuyen = normRouteCodeForRoster(req.body.maTuyen || req.body.tuyen || '');
    var dateISO = parseDateToISO(req.body.date || getVietnamTodayISO());
    var slotIndex = Number.isInteger(req.body.slotIndex) ? req.body.slotIndex : (req.body.slotIndex !== undefined && req.body.slotIndex !== '' ? parseInt(req.body.slotIndex, 10) : -1);
    var slot = normalizeRosterSlotLabel(req.body.slot || '');
    var vehicle = String(req.body.vehicle || '').trim();

    if (!maTuyen || (!slot && slotIndex < 0)) {
      return res.status(400).json({ success: false, error: 'Thiếu mã tuyến hoặc vị trí nốt' });
    }
    if (!vehicle) return res.status(400).json({ success: false, error: 'Chưa chọn biển số thay thế' });

    var doc = await BusModel.findOne({ key: 'main_data' });
    if (!doc) return res.status(404).json({ success: false, error: 'Không tìm thấy main_data' });
    var raw = doc.data || {};
    var scope = checkRosterXnScope(req, raw, maTuyen);
    if (!scope.ok) return res.status(403).json({ success: false, error: scope.message });

    if (!raw.xepNotList || !raw.xepNotList[maTuyen]) {
      return res.status(404).json({ success: false, error: 'Tuyến này chưa cấu hình xếp nốt' });
    }
    var cfg = raw.xepNotList[maTuyen];
    if (!cfg.overrides) cfg.overrides = {};
    if (!Array.isArray(cfg.overrides[dateISO])) cfg.overrides[dateISO] = [];

    var list = cfg.overrides[dateISO];
    var resolvedSlot = (slotIndex >= 0 && cfg.pattern && cfg.pattern[slotIndex]) ? normalizeRosterSlotLabel(cfg.pattern[slotIndex]) : slot;
    var idx = list.findIndex(function(x) {
      return (slotIndex >= 0 && x.slotIndex === slotIndex) || (slotIndex < 0 && normalizeRosterSlotLabel(x.slot) === resolvedSlot);
    });
    var entry = slotIndex >= 0 ? { slotIndex: slotIndex, slot: resolvedSlot, vehicle: vehicle } : { slot: resolvedSlot, vehicle: vehicle };
    if (idx !== -1) list[idx] = entry;
    else list.push(entry);

    doc.data = raw;
    doc.markModified('data');
    await doc.save();
    clearCache();

    return res.json({
      ok: true,
      success: true,
      tuyen: maTuyen,
      date: dateISO,
      slotIndex: slotIndex,
      slot: resolvedSlot,
      vehicle: vehicle,
      message: 'Đã đổi nóng [' + resolvedSlot + '] → ' + vehicle + ' ngày ' + dateISO
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 5. Admin: Go doi not nong cua 1 dong trong 1 ngay
app.post('/api/admin/huy-doi-not-nong', verifyAdmin, async function(req, res) {
  try {
    var maTuyen = normRouteCodeForRoster(req.body.maTuyen || req.body.tuyen || '');
    var dateISO = parseDateToISO(req.body.date || getVietnamTodayISO());
    var slotIndex = Number.isInteger(req.body.slotIndex) ? req.body.slotIndex : (req.body.slotIndex !== undefined && req.body.slotIndex !== '' ? parseInt(req.body.slotIndex, 10) : -1);
    var slot = normalizeRosterSlotLabel(req.body.slot || '');

    var doc = await BusModel.findOne({ key: 'main_data' });
    if (!doc) return res.status(404).json({ success: false, error: 'Không tìm thấy main_data' });
    var raw = doc.data || {};
    var scope = checkRosterXnScope(req, raw, maTuyen);
    if (!scope.ok) return res.status(403).json({ success: false, error: scope.message });

    var cfg = raw.xepNotList && raw.xepNotList[maTuyen];
    if (cfg && cfg.overrides && Array.isArray(cfg.overrides[dateISO])) {
      cfg.overrides[dateISO] = cfg.overrides[dateISO].filter(function(x) {
        if (slotIndex >= 0 && Number.isInteger(x.slotIndex)) return x.slotIndex !== slotIndex;
        return normalizeRosterSlotLabel(x.slot) !== slot;
      });
      if (cfg.overrides[dateISO].length === 0) delete cfg.overrides[dateISO];
      doc.data = raw;
      doc.markModified('data');
      await doc.save();
      clearCache();
    }
    return res.json({ ok: true, success: true, message: 'Đã hoàn tác về chu kỳ gốc!' });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 6. Admin: Xoa cau hinh xep not cua 1 tuyen
app.post('/api/admin/xoa-xep-not', verifyAdmin, async function(req, res) {
  try {
    var maTuyen = normRouteCodeForRoster(req.body.maTuyen || req.body.tuyen || '');
    if (!maTuyen) return res.status(400).json({ success: false, error: 'Thiếu mã tuyến' });

    var doc = await BusModel.findOne({ key: 'main_data' });
    if (!doc) return res.status(404).json({ success: false, error: 'Không tìm thấy main_data' });
    var raw = doc.data || {};
    var scope = checkRosterXnScope(req, raw, maTuyen);
    if (!scope.ok) return res.status(403).json({ success: false, error: scope.message });

    if (raw.xepNotList && raw.xepNotList[maTuyen]) {
      delete raw.xepNotList[maTuyen];
      doc.data = raw;
      doc.markModified('data');
      await doc.save();
      clearCache();
    }
    return res.json({ ok: true, success: true, message: 'Đã xóa cấu hình xếp nốt tuyến ' + maTuyen });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});


// ================= API BAN DO & LO TRINH TUYEN =================

app.listen(PORT, () => {
  console.log(`=== SERVER RUNNING ON PORT ${PORT} ===`);
});
