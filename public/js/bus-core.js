/* === BUS-CORE.JS — LOGIC NGHIỆP VỤ GỐC TÁCH TỪ public/index.html === */
(function (global) {
  function chuanHoaGio(str) {
    if (!str) return "";
    str = String(str).trim();
    const parts = str.split(":");
    if (parts.length >= 2) {
      const h = parseInt(parts[0], 10);
      const m = parseInt(parts[1], 10);
      if (!isNaN(h) && !isNaN(m)) return h + ":" + (m < 10 ? "0" + m : m);
    }
    return str;
  }

  function chuyenPhut(t) {
    if (!t) return 0;
    const p = String(t).split(":");
    return p.length >= 2 ? parseInt(p[0], 10) * 60 + parseInt(p[1], 10) : 0;
  }

  function phanTichPhutGio(timeStr) {
    const m = String(timeStr || "").trim().match(/^(\d{1,2}):(\d{2})/);
    if (!m) return NaN;
    return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
  }

  function dinhDangGioChuH(timeStr) {
    const m = String(timeStr || "").trim().match(/^(\d{1,2}):(\d{2})/);
    if (!m) return String(timeStr || "").trim();
    return parseInt(m[1], 10) + "h" + m[2];
  }

  // Trả về dữ liệu sạch cho Biểu đồ dọc (STT | Đầu A | Đầu B) & tính tần suất
  function phanTichDuLieuBieuDo(res) {
    if (!res || !res.success || !Array.isArray(res.rawData) || res.rawData.length === 0) {
      return null;
    }

    const rawData = res.rawData;
    const customDauA = res.dauA || "";
    const customDauB = res.dauB || "";
    const bannerLines = [];
    let startRow = -1;
    const diemDanhCols = [];

    for (let i = 0; i < rawData.length; i++) {
      const valCol0 = String(rawData[i][0] || "").trim();
      if (valCol0 === "1" || valCol0 === "01") {
        startRow = i;
        break;
      }

      for (let col = 0; col < rawData[i].length; col++) {
        const cellStr = String(rawData[i][col] || "").toLowerCase();
        if (cellStr.includes("điểm danh") && !diemDanhCols.includes(col)) {
          diemDanhCols.push(col);
        }
      }

      const rowString = rawData[i].join(" ");
      if ((valCol0 === "" && rowString.includes(":")) || rowString.toLowerCase().includes("giờ gạch chân")) {
        continue;
      }

      const fullText = rawData[i].filter(c => c && String(c).trim() !== "").join(" - ").trim();
      if (
        fullText.length > 3 &&
        !fullText.toLowerCase().includes("đầu a-b") &&
        fullText.toLowerCase() !== "nốt" &&
        !fullText.toLowerCase().includes("điểm danh")
      ) {
        bannerLines.push(fullText);
      }
    }

    if (startRow === -1) startRow = 0;
    const tableData = rawData.slice(startRow);
    const cleanTableData = [];

    for (let j = 0; j < tableData.length; j++) {
      const col0 = String(tableData[j][0] || "").trim();
      if (col0 !== "" && !isNaN(col0)) {
        cleanTableData.push(tableData[j]);
        if (j + 1 < tableData.length) cleanTableData.push(tableData[j + 1]);
      }
    }

    const rawA = [];
    const rawB = [];
    let resolvedDauA = customDauA;
    let resolvedDauB = customDauB;
    let totalTrips = 0;

    for (let r = 0; r < cleanTableData.length; r += 2) {
      const rowA = cleanTableData[r];
      const rowB = cleanTableData[r + 1] || [];
      const notVal = rowA[0] ? String(rowA[0]).trim() : "";
      if (!notVal && (!rowA[1] || String(rowA[1]).trim() === "")) continue;

      const dauA = customDauA || (rowA[1] ? String(rowA[1]).trim() : "");
      const dauB = customDauB || (rowB[1] ? String(rowB[1]).trim() : "");
      if (!resolvedDauA && dauA) resolvedDauA = dauA;
      if (!resolvedDauB && dauB) resolvedDauB = dauB;

      let endC = Math.max(rowA.length, rowB.length);
      const lastA = String(rowA[endC - 1] || "").trim();
      const lastB = String(rowB[endC - 1] || "").trim();
      if (
        (lastA !== "" && !isNaN(lastA) && !lastA.includes(":")) ||
        (lastB !== "" && !isNaN(lastB) && !lastB.includes(":"))
      ) {
        endC -= 1;
      }

      for (let c = 2; c < endC; c++) {
        const valA = chuanHoaGio(rowA[c] ? String(rowA[c]).trim() : "");
        const valB = chuanHoaGio(rowB[c] ? String(rowB[c]).trim() : "");

        if (diemDanhCols.includes(c)) continue;
        if (valA.toLowerCase().includes("thay ca") || valB.toLowerCase().includes("thay ca")) continue;
        if (!valA && !valB) continue;

        totalTrips++;
        const pA = phanTichPhutGio(valA);
        const pB = phanTichPhutGio(valB);

        if (valA && valB && !isNaN(pA) && !isNaN(pB)) {
          let adjA = pA;
          let adjB = pB;
          if (pA >= 1140 && pB < 300) adjB += 1440;
          else if (pB >= 1140 && pA < 300) adjA += 1440;
          if (adjA <= adjB) rawA.push({ time: valA, rawMin: pA });
          else rawB.push({ time: valB, rawMin: pB });
        } else if (valA && !isNaN(pA)) {
          rawA.push({ time: valA, rawMin: pA });
        } else if (valB && !isNaN(pB)) {
          rawB.push({ time: valB, rawMin: pB });
        }
      }
    }

    const sortTrips = arr =>
      arr
        .map(t => ({ ...t, opMin: t.rawMin < 240 ? t.rawMin + 1440 : t.rawMin }))
        .sort((a, b) => a.opMin - b.opMin);

    return {
      bannerLines,
      dauAName: resolvedDauA || "Đầu A",
      dauBName: resolvedDauB || "Đầu B",
      tripsA: sortTrips(rawA),
      tripsB: sortTrips(rawB),
      totalTrips
    };
  }

  // Trả về dữ liệu sạch cho Biểu đồ ngang (theo từng Nốt, giữ đúng cột Điểm danh & Thay ca)
  function phanTichBangNgang(res) {
    if (!res || !res.success || !Array.isArray(res.rawData) || res.rawData.length === 0) {
      return null;
    }

    const rawData = res.rawData;
    const customDauA = res.dauA || "";
    const customDauB = res.dauB || "";
    const bannerLines = [];
    let startRow = -1;
    const diemDanhCols = [];

    for (let i = 0; i < rawData.length; i++) {
      const valCol0 = String(rawData[i][0] || "").trim();
      if (valCol0 === "1" || valCol0 === "01") {
        startRow = i;
        break;
      }
      for (let col = 0; col < rawData[i].length; col++) {
        const cellStr = String(rawData[i][col] || "").toLowerCase();
        if (cellStr.includes("điểm danh") && !diemDanhCols.includes(col)) {
          diemDanhCols.push(col);
        }
      }
      const rowString = rawData[i].join(" ");
      if ((valCol0 === "" && rowString.includes(":")) || rowString.toLowerCase().includes("giờ gạch chân")) continue;
      const fullText = rawData[i].filter(c => c && String(c).trim() !== "").join(" - ").trim();
      if (
        fullText.length > 3 &&
        !fullText.toLowerCase().includes("đầu a-b") &&
        fullText.toLowerCase() !== "nốt" &&
        !fullText.toLowerCase().includes("điểm danh")
      ) {
        bannerLines.push(fullText);
      }
    }

    if (startRow === -1) startRow = 0;
    const tableData = rawData.slice(startRow);
    const cleanTableData = [];
    for (let j = 0; j < tableData.length; j++) {
      const col0 = String(tableData[j][0] || "").trim();
      if (col0 !== "" && !isNaN(col0)) {
        cleanTableData.push(tableData[j]);
        if (j + 1 < tableData.length) cleanTableData.push(tableData[j + 1]);
      }
    }

    const notList = [];
    for (let r = 0; r < cleanTableData.length; r += 2) {
      const rowA = cleanTableData[r];
      const rowB = cleanTableData[r + 1] || [];
      const notVal = rowA[0] ? String(rowA[0]).trim() : "";
      if (!notVal && (!rowA[1] || String(rowA[1]).trim() === "")) continue;

      const dauA = customDauA || (rowA[1] ? String(rowA[1]).trim() : "");
      const dauB = customDauB || (rowB[1] ? String(rowB[1]).trim() : "");
      const cells = [];
      let totalTrips = 0;
      let endC = Math.max(rowA.length, rowB.length);

      const lastA = String(rowA[endC - 1] || "").trim();
      const lastB = String(rowB[endC - 1] || "").trim();
      if (
        (lastA !== "" && !isNaN(lastA) && !lastA.includes(":")) ||
        (lastB !== "" && !isNaN(lastB) && !lastB.includes(":"))
      ) {
        endC -= 1;
      }

      for (let c = 2; c < endC; c++) {
        const valA = chuanHoaGio(rowA[c] ? String(rowA[c]).trim() : "");
        const valB = chuanHoaGio(rowB[c] ? String(rowB[c]).trim() : "");

        if (diemDanhCols.includes(c)) {
          const valDD = valA || valB;
          cells.push(valDD ? { type: "diemdanh", val: valDD } : { type: "empty" });
          continue;
        }
        if (valA.toLowerCase().includes("thay ca") || valB.toLowerCase().includes("thay ca")) {
          cells.push({ type: "thayca" });
          continue;
        }
        if (!valA && !valB) {
          cells.push({ type: "empty" });
          continue;
        }

        totalTrips++;
        const pA = chuyenPhut(valA);
        const pB = chuyenPhut(valB);

        if (valA && valB) {
          cells.push({
            type: "flight",
            dir: pA < pB ? 1 : 2,
            top: valA,
            btm: valB
          });
        } else if (valA) {
          cells.push({ type: "flight", dir: 1, top: valA, btm: "" });
        } else {
          cells.push({ type: "flight", dir: 2, top: "", btm: valB });
        }
      }
      notList.push({ not: notVal || r / 2 + 1, dauA, dauB, cells, totalTrips });
    }

    let maxCols = 0;
    let grandTotal = 0;
    notList.forEach(item => {
      while (item.cells.length > 0 && item.cells[item.cells.length - 1].type === "empty") {
        item.cells.pop();
      }
      if (item.cells.length > maxCols) maxCols = item.cells.length;
      grandTotal += item.totalTrips;
    });

    return { bannerLines, notList, maxCols, grandTotal };
  }

  function tinhThoiGianHoatDongVaTanSuat(parsed) {
    if (!parsed) return { thoiGianHoatDong: "-", tanSuat: "-" };
    const { tripsA, tripsB } = parsed;
    let thoiGianHoatDong = "-";
    const hasA = tripsA.length > 0;
    const hasB = tripsB.length > 0;

    if (hasA && hasB) {
      const startA = dinhDangGioChuH(tripsA[0].time);
      const endA = dinhDangGioChuH(tripsA[tripsA.length - 1].time);
      const startB = dinhDangGioChuH(tripsB[0].time);
      const endB = dinhDangGioChuH(tripsB[tripsB.length - 1].time);
      thoiGianHoatDong =
        startA === startB && endA === endB
          ? `${startA} - ${endA}`
          : `Đầu A: ${startA} - ${endA}; Đầu B: ${startB} - ${endB}`;
    } else if (hasA) {
      thoiGianHoatDong = `${dinhDangGioChuH(tripsA[0].time)} - ${dinhDangGioChuH(tripsA[tripsA.length - 1].time)}`;
    } else if (hasB) {
      thoiGianHoatDong = `${dinhDangGioChuH(tripsB[0].time)} - ${dinhDangGioChuH(tripsB[tripsB.length - 1].time)}`;
    }

    const diffSet = new Set();
    for (let i = 1; i < tripsA.length; i++) {
      const d = tripsA[i].opMin - tripsA[i - 1].opMin;
      if (d > 0) diffSet.add(d);
    }
    for (let i = 1; i < tripsB.length; i++) {
      const d = tripsB[i].opMin - tripsB[i - 1].opMin;
      if (d > 0) diffSet.add(d);
    }

    const sortedDiffs = Array.from(diffSet).sort((a, b) => a - b);
    const tanSuat = sortedDiffs.length > 0 ? sortedDiffs.join(" - ") + " phút/chuyến" : "-";
    return { thoiGianHoatDong, tanSuat };
  }


  function getIdxTodayVN() {
    const now = new Date();
    const vn = new Date(now.getTime() + 7 * 60 * 60 * 1000);
    return vn.toISOString().slice(0, 10);
  }

  function isIdxRouteHidden(r) {
    if (!r || !r.hiddenUntil) return false;
    const h = String(r.hiddenUntil).trim().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(h)) return false;
    return h > getIdxTodayVN();
  }

  function sapXepThongMinh(a, b) {
    const strA = String(a || "").trim();
    const strB = String(b || "").trim();
    return strA.localeCompare(strB, undefined, { numeric: true, sensitivity: "base" });
  }

  function chuanHoaTenXe(xe) {
    const nhanHieu = (xe && xe.nhanHieu ? xe.nhanHieu : "").trim();
    const chungLoai = (xe && xe.chungLoai ? xe.chungLoai : "").trim();
    if (nhanHieu && chungLoai) {
      if (!chungLoai.toLowerCase().includes(nhanHieu.toLowerCase())) {
        return nhanHieu + " " + chungLoai;
      }
      return chungLoai;
    }
    return chungLoai || nhanHieu || "-";
  }

  function extractMaTuyenIdx(str) {
    const m = String(str || "").trim().match(/^([0-9A-Za-z]+)/);
    return m ? m[1].toUpperCase().replace(/[^0-9A-Z]/g, "") : "";
  }

  function tenThuTiengViet(dc) {
    const map = { T2: "Thứ 2", T3: "Thứ 3", T4: "Thứ 4", T5: "Thứ 5", T6: "Thứ 6", T7: "Thứ 7", CN: "Chủ nhật" };
    return map[dc] || dc || "";
  }

  function parseTabInfo(tabName) {
    if (!tabName) return { dayRange: "Cả tuần", dateStr: "Hiện hành", dateObj: new Date(0), sortKey: "00000000" };
    const match = String(tabName).match(/(\d{1,2})[\/\.](\d{1,2})[\/\.](\d{2,4})/);
    let dateObj = new Date(0);
    let dateStr = "Hiện hành";
    let sortKey = "00000000";

    if (match) {
      const d = parseInt(match[1], 10);
      const mo = parseInt(match[2], 10);
      let y = parseInt(match[3], 10);
      if (y < 100) y += 2000;
      dateObj = new Date(y, mo - 1, d);
      const dd = String(d).padStart(2, "0");
      const mm = String(mo).padStart(2, "0");
      const yyyy = String(y);
      dateStr = dd + "/" + mm + "/" + yyyy;
      sortKey = yyyy + mm + dd;
    }

    let dayRange = "Cả tuần";
    const parts = String(tabName).split(",");
    if (parts.length > 1) {
      dayRange = parts.slice(1).join(",").replace(")", "").trim();
    } else if (String(tabName).includes("CN")) {
      dayRange = "CN";
    }
    return { dayRange, dateStr, dateObj, sortKey };
  }

  function kiemTraNgayThuKhop(tabName, thuDaChon) {
    const targetDay = thuDaChon === "CN" ? "CN" : String(thuDaChon || "").replace("T", "");
    const parenMatch = String(tabName || "").match(/\(([^)]+)\)/);
    if (!parenMatch) return true;

    const innerText = parenMatch[1];
    if (!/2|3|4|5|6|7|CN/i.test(innerText)) return true;

    const parts = innerText.split(",").map(s => s.trim());
    const dayParts = parts.filter(p => !p.match(/^\d{1,2}[\/\.]\d{1,2}[\/\.]\d{2,4}$/));
    if (dayParts.length === 0) return true;

    const tokens = dayParts.join(", ").split(",").map(s => s.trim());
    const parseVal = val => (val === "CN" ? 8 : parseInt(val, 10));
    const targetVal = parseVal(targetDay);

    for (const token of tokens) {
      if (token.includes("-")) {
        const rangeParts = token.split("-").map(s => s.trim().toUpperCase());
        const startVal = parseVal(rangeParts[0]);
        const endVal = parseVal(rangeParts[1]);
        if (!isNaN(startVal) && !isNaN(endVal) && !isNaN(targetVal)) {
          if (targetVal >= startVal && targetVal <= endVal) return true;
        }
      } else {
        const tok = token.toUpperCase().replace("T", "");
        if (tok === targetDay || (!isNaN(targetVal) && parseVal(tok) === targetVal)) return true;
      }
    }
    return false;
  }

  function locDanhMucTheoTuyen(danhMucData, xn, tuyen) {
    const list = Array.isArray(danhMucData) ? danhMucData : [];
    const maTarget = extractMaTuyenIdx(tuyen);
    const tuyenUpper = String(tuyen || "").trim().toUpperCase();
    const isSame = item => {
      const itemMa = extractMaTuyenIdx(item.maTuyen || item.tuyen || item.tenTab);
      if (maTarget && itemMa) return itemMa === maTarget;
      const tStr = String(item.tuyen || "").trim().toUpperCase();
      return tStr === tuyenUpper || tStr.startsWith(tuyenUpper + " -") || tStr.startsWith(tuyenUpper + ".");
    };
    const byXn = list.filter(item => (!xn || item.xn === xn) && isSame(item));
    return byXn.length ? byXn : list.filter(isSame);
  }

  function timKetQuaTabPhuHop(danhMucData, xn, tuyen, ngayChonStr, thuDaChon) {
    if (!tuyen) return { tabName: null, notice: "" };
    const dsTabCuaTuyen = locDanhMucTheoTuyen(danhMucData, xn, tuyen);
    if (!dsTabCuaTuyen.length) return { tabName: null, notice: "" };

    const enriched = dsTabCuaTuyen.map(item => {
      const rawLabel = item.tenTab || item.bieuDo || "";
      const info = parseTabInfo(rawLabel);
      return {
        item,
        tenTab: item.tenTab || rawLabel,
        dateStr: info.dateStr || "",
        sortKey: info.sortKey || "00000000"
      };
    });

    const targetInfo = parseTabInfo(ngayChonStr || "");
    const targetKey = targetInfo.sortKey || "00000000";

    const matchingDayTabs = enriched.filter(x => kiemTraNgayThuKhop(x.tenTab, thuDaChon));
    const validUpToDate = matchingDayTabs
      .filter(x => targetKey === "00000000" || x.sortKey === "00000000" || x.sortKey <= targetKey)
      .sort((a, b) => b.sortKey.localeCompare(a.sortKey));

    if (validUpToDate.length > 0) {
      const chosen = validUpToDate[0];
      let notice = "";
      if (targetKey !== "00000000" && chosen.sortKey !== "00000000" && chosen.sortKey < targetKey) {
        notice = "Mốc <b>" + ngayChonStr + "</b> không có điều chỉnh riêng cho <b>" + tenThuTiengViet(thuDaChon) + "</b> — đang hiển thị biểu đồ tiếp tục áp dụng từ <b>" + chosen.dateStr + "</b>.";
      }
      return { tabName: chosen.tenTab, notice, isMissingDay: false };
    }
    return { tabName: null, notice: "Tuyến này chưa có biểu đồ chạy xe phù hợp cho ngày đã chọn.", isMissingDay: true };
  }


  const _tableDataCache = {};

  async function fetchTableDataCached(tabName, tuyen, apiBase) {
    const key = tabName + "|||" + tuyen;
    if (_tableDataCache[key]) return _tableDataCache[key];
    const base = apiBase || "";
    const url = base + "/api/table-data?tab=" + encodeURIComponent(tabName) + "&tuyen=" + encodeURIComponent(tuyen);
    const res = await fetch(url).then(r => r.json());
    if (res && res.success) _tableDataCache[key] = res;
    return res;
  }

  function clearTableDataCache() {
    Object.keys(_tableDataCache).forEach(k => delete _tableDataCache[k]);
  }

  // Tổng hợp Tổng lượt 7 ngày đúng 100% logic xemTongLuot() gốc
  async function tongHopTongLuot({ danhMucData, allRoutes, xn = "", tuyen = "", ngayApDung = "", apiBase = "" }) {
    const routeMap = new Map();
    if (tuyen) {
      const ma = extractMaTuyenIdx(tuyen) || tuyen;
      routeMap.set((xn || "") + "|" + ma, { xn, tenTuyen: tuyen, maTuyen: ma });
    } else {
      (allRoutes || []).forEach(r => {
        if (r.status === "locked") return;
        if (xn && r.xn !== xn) return;
        const ten = r.tenTuyen || r.maTuyen || "";
        const ma = extractMaTuyenIdx(r.maTuyen || ten) || ten;
        const key = (r.xn || "") + "|" + ma;
        if (ten && !routeMap.has(key) && !isIdxRouteHidden(r)) {
          routeMap.set(key, { xn: r.xn || "", tenTuyen: ten, maTuyen: ma });
        }
      });
      (danhMucData || []).forEach(item => {
        if (xn && item.xn !== xn) return;
        const ten = item.tuyen || "";
        const ma = extractMaTuyenIdx(ten) || ten;
        const key = (item.xn || "") + "|" + ma;
        if (ten && !routeMap.has(key)) {
          routeMap.set(key, { xn: item.xn || "", tenTuyen: ten, maTuyen: ma });
        }
      });
    }

    const routes = Array.from(routeMap.values()).sort((a, b) => sapXepThongMinh(a.maTuyen, b.maTuyen));
    if (routes.length === 0) return { routes: [], rows: [], sumDays: { T2: 0, T3: 0, T4: 0, T5: 0, T6: 0, T7: 0, CN: 0 } };

    const dayCodes = ["T2", "T3", "T4", "T5", "T6", "T7", "CN"];
    const uniqueTasks = new Map();
    const routePlan = routes.map(r => {
      const dayTabs = {};
      dayCodes.forEach(dc => {
        const resLookup = timKetQuaTabPhuHop(danhMucData, r.xn, r.tenTuyen, ngayApDung, dc);
        const tab = resLookup && resLookup.tabName ? resLookup.tabName : null;
        dayTabs[dc] = tab;
        if (tab) {
          const tKey = tab + "|||" + r.tenTuyen;
          if (!uniqueTasks.has(tKey)) uniqueTasks.set(tKey, { tab, tuyen: r.tenTuyen });
        }
      });
      return { ...r, dayTabs };
    });

    const taskList = Array.from(uniqueTasks.values());
    const BATCH_SIZE = 10;
    for (let i = 0; i < taskList.length; i += BATCH_SIZE) {
      const batch = taskList.slice(i, i + BATCH_SIZE);
      await Promise.all(batch.map(t => fetchTableDataCached(t.tab, t.tuyen, apiBase).catch(() => null)));
    }

    const sumDays = { T2: 0, T3: 0, T4: 0, T5: 0, T6: 0, T7: 0, CN: 0 };
    const rows = routePlan.map((rp, idx) => {
      const counts = {};
      let repParsed = null;
      dayCodes.forEach(dc => {
        const tab = rp.dayTabs[dc];
        if (!tab) { counts[dc] = 0; return; }
        const rawRes = _tableDataCache[tab + "|||" + rp.tenTuyen];
        const parsed = phanTichDuLieuBieuDo(rawRes);
        const trips = parsed ? parsed.totalTrips : 0;
        counts[dc] = trips;
        sumDays[dc] += trips;
        if (!repParsed && parsed && trips > 0) repParsed = parsed;
      });
      const { thoiGianHoatDong, tanSuat } = tinhThoiGianHoatDongVaTanSuat(repParsed);
      return {
        stt: idx + 1,
        maTuyen: rp.maTuyen,
        tenTuyen: rp.tenTuyen,
        thoiGianHoatDong,
        tanSuat,
        counts
      };
    });

    return { routes, rows, sumDays };
  }

  function tachDongThongMinh(str, maxChars) {
    const clean = String(str || "").trim().replace(/\s+/g, " ");
    if (!clean) return [""];
    if (clean.length <= maxChars) return [clean];
    const words = clean.split(" ");
    if (words.length === 1) return [clean];

    if (clean.length <= maxChars * 2.25) {
      const mid = Math.floor(clean.length / 2);
      let bestIdx = -1, bestDiff = Infinity, acc = 0;
      for (let i = 0; i < words.length - 1; i++) {
        acc += words[i].length + (i > 0 ? 1 : 0);
        const diff = Math.abs(acc - mid);
        if (diff < bestDiff) { bestDiff = diff; bestIdx = i; }
      }
      if (bestIdx >= 0) {
        return [words.slice(0, bestIdx + 1).join(" "), words.slice(bestIdx + 1).join(" ")];
      }
    }

    const lines = [];
    let cur = "";
    words.forEach(w => {
      if (!cur) cur = w;
      else if ((cur + " " + w).length <= maxChars) cur += " " + w;
      else { lines.push(cur); cur = w; }
    });
    if (cur) lines.push(cur);
    return lines;
  }

  function escapeXmlSvg(s) {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  // Tạo chuỗi SVG sơ đồ tuyến đúng thuật toán gốc, phối màu BusInfo v2
  function taoSoDoTuyenSVG(dauA, dauB, tramDiStr, tramVeStr) {
    const listDi = tramDiStr ? tramDiStr.split(",").map(s => s.trim()).filter(Boolean) : [];
    const listVe = tramVeStr ? tramVeStr.split(",").map(s => s.trim()).filter(Boolean) : [];

    const maxStations = Math.max(listDi.length, listVe.length, 1);
    const dynamicWidth = Math.max(1300, maxStations * 105 + 560);
    const scaleRatio = Math.max(1, dynamicWidth / 1300);

    const epFontSize = Math.round(16 * Math.pow(scaleRatio, 0.85));
    const epLineHeight = Math.round(epFontSize * 1.22);

    const epLinesA = tachDongThongMinh((dauA || "Đầu A").toUpperCase(), 20);
    const epLinesB = tachDongThongMinh((dauB || "Đầu B").toUpperCase(), 20);
    const wrappedDi = listDi.map(t => tachDongThongMinh(t, 20));
    const wrappedVe = listVe.map(t => tachDongThongMinh(t, 20));

    let maxVisualStationLen = 0;
    let hasMultiLineStation = false;
    [...wrappedDi, ...wrappedVe].forEach(lines => {
      if (lines.length > 1) hasMultiLineStation = true;
      lines.forEach(l => { if (l.length > maxVisualStationLen) maxVisualStationLen = l.length; });
    });

    const paddingY = maxVisualStationLen > 16 || hasMultiLineStation ? 95 : 68;
    let yTop = 85 + paddingY;
    let yBottom = yTop + 84;
    let totalHeight = yBottom + paddingY + 35;

    const maxEpChars = Math.max(...epLinesA.map(l => l.length), ...epLinesB.map(l => l.length), 1);
    const neededEpHeight = Math.ceil(maxEpChars * epFontSize * 0.64) + 50;
    if (totalHeight < neededEpHeight) {
      const extra = Math.ceil((neededEpHeight - totalHeight) / 2);
      yTop += extra;
      yBottom += extra;
      totalHeight += extra * 2;
    }

    const marginSide = Math.max(240, 175 + Math.max(epLinesA.length, epLinesB.length) * epLineHeight);
    const startX = marginSide;
    const endX = dynamicWidth - marginSide;
    const span = endX - startX;

    let svgHtml = `
      <svg viewBox="0 0 ${dynamicWidth} ${totalHeight}" style="width:100%; height:auto; min-width:950px; overflow:visible;">
        <style>
          text { font-family:'Inter',-apple-system,BlinkMacSystemFont,Arial,sans-serif !important; text-rendering:geometricPrecision; -webkit-font-smoothing:antialiased; }
          .station-text-top { font-size:11px; fill:#1e293b; font-weight:600; text-anchor:start; }
          .station-text-bottom { font-size:11px; fill:#1e293b; font-weight:600; text-anchor:end; }
          .line-bus { stroke:#0f3b4a; stroke-width:3; fill:none; stroke-linejoin:round; }
          .node-dot { fill:#006885; stroke:#fff; stroke-width:1.2; r:5.5; }
          .endpoint-text { font-size:${epFontSize}px; font-weight:900; fill:#00556e; text-anchor:middle; letter-spacing:0.3px; }
        </style>
        <polygon points="${startX},${yTop} ${endX},${yTop} ${endX + 35},${yBottom} ${startX - 35},${yBottom}" fill="none" stroke="#0f3b4a" stroke-width="3" stroke-linejoin="round" />
        <line x1="${startX}" y1="${yTop}" x2="${endX}" y2="${yTop}" class="line-bus" />
        <line x1="${startX}" y1="${yBottom}" x2="${endX}" y2="${yBottom}" class="line-bus" />
    `;

    const yCenter = (yTop + yBottom) / 2;
    const xPosA = startX - 65 - ((epLinesA.length - 1) * epLineHeight * 0.55);
    const xPosB = endX + 65 + ((epLinesB.length - 1) * epLineHeight * 0.55);

    const makeTspans = lines => lines.map((line, i) => {
      const dy = i === 0 ? -((lines.length - 1) * epLineHeight) / 2 : epLineHeight;
      return `<tspan x="0" dy="${dy}">${escapeXmlSvg(line)}</tspan>`;
    }).join("");

    svgHtml += `
      <g transform="translate(${xPosA}, ${yCenter}) rotate(-90)"><text class="endpoint-text">${makeTspans(epLinesA)}</text></g>
      <g transform="translate(${xPosB}, ${yCenter}) rotate(-90)"><text class="endpoint-text">${makeTspans(epLinesB)}</text></g>
    `;

    const stepDi = span / (wrappedDi.length + 1);
    wrappedDi.forEach((lines, idx) => {
      const cx = startX + stepDi * (idx + 1);
      const tspans = lines.map((line, i) => `<tspan x="0" dy="${i === 0 ? -((lines.length - 1) * 13) : 13}">${escapeXmlSvg(line)}</tspan>`).join("");
      svgHtml += `<circle cx="${cx}" cy="${yTop}" class="node-dot" /><g transform="translate(${cx}, ${yTop - 14})"><text class="station-text-top" transform="rotate(-35)">${tspans}</text></g>`;
    });

    const stepVe = span / (wrappedVe.length + 1);
    wrappedVe.forEach((lines, idx) => {
      const cx = endX - stepVe * (idx + 1);
      const tspans = lines.map((line, i) => `<tspan x="0" dy="${i === 0 ? 0 : 13}">${escapeXmlSvg(line)}</tspan>`).join("");
      svgHtml += `<circle cx="${cx}" cy="${yBottom}" class="node-dot" /><g transform="translate(${cx}, ${yBottom + 18})"><text class="station-text-bottom" transform="rotate(-35)">${tspans}</text></g>`;
    });

    return svgHtml + "</svg>";
  }


  function todayVN() {
    return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Ho_Chi_Minh" });
  }

  function shiftDate(iso, delta) {
    const d = new Date(iso + "T12:00:00+07:00");
    d.setDate(d.getDate() + delta);
    return d.toLocaleDateString("en-CA", { timeZone: "Asia/Ho_Chi_Minh" });
  }

  function isRestLabel(s) {
    return /ngh[iỉ]|ra\s*b[ảa]ng|d[uự]\s*ph[oò]ng|\bdp\b|\btr[uự]c\b|\boff\b/i.test(String(s || ""));
  }

  function isStandbyLabel(s) {
    return /\btr[uự]c\b/i.test(String(s || ""));
  }

  function isSundayRestLabel(s) {
    return /ngh[iỉ]\s*tu[ầa]n/i.test(String(s || ""));
  }

  function normBks(s) {
    return String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  }

  function shortSlot(slot) {
    const s = String(slot || "").trim();
    const m = s.match(/n[ốo]t\s*(\d+)/i);
    if (m) return m[1];
    if (/ngh[iỉ]/i.test(s)) return "Nghỉ";
    if (/tr[uự]c/i.test(s)) return "Trực";
    return s || "—";
  }

  const _xepNotInflight = {};

  async function fetchXepNot(maTuyen, dateIso, apiBase) {
    const clean = String(maTuyen || "").trim().toUpperCase();
    if (!clean) return { configured: false, roster: [] };
    const date = dateIso || todayVN();
    const key = clean + "|" + date;
    if (_xepNotInflight[key]) return _xepNotInflight[key];

    const base = apiBase || "";
    const url = base + "/api/xep-not?_t=" + Date.now() + "&tuyen=" + encodeURIComponent(clean) + "&date=" + encodeURIComponent(date);
    const p = fetch(url, { cache: "no-store" })
      .then(r => r.json())
      .then(d => {
        delete _xepNotInflight[key];
        return d && d.configured && Array.isArray(d.roster) ? d : { configured: false, roster: [] };
      })
      .catch(() => {
        delete _xepNotInflight[key];
        return { configured: false, roster: [] };
      });
    _xepNotInflight[key] = p;
    return p;
  }

  function classifyRosterChip(item) {
    const sunRest = !!item.isSundayRest || isSundayRestLabel(item.slot);
    const standby = isStandbyLabel(item.slot);
    const rest = isRestLabel(item.slot);
    const tips = [];
    if (sunRest && item.originalSlot) tips.push("Nghỉ tuần (từ " + item.originalSlot + " — lịch Chủ nhật)");
    if (item.timeRange) tips.push("Giờ chạy: " + item.timeRange);
    if (item.luot) tips.push(item.luot + " lượt");
    if (item.isOverride) tips.push("Đổi nóng từ: " + (item.originalVehicle || ""));
    return {
      sunRest,
      standby,
      rest,
      isOverride: !!item.isOverride,
      label: item.slot + ": " + item.vehicle + (item.isOverride ? " *" : ""),
      title: tips.join(" | ")
    };
  }

  global.BusCore = {
    chuanHoaGio,
    chuyenPhut,
    phanTichPhutGio,
    dinhDangGioChuH,
    phanTichDuLieuBieuDo,
    phanTichBangNgang,
    tinhThoiGianHoatDongVaTanSuat,
    getIdxTodayVN,
    isIdxRouteHidden,
    sapXepThongMinh,
    chuanHoaTenXe,
    extractMaTuyenIdx,
    tenThuTiengViet,
    parseTabInfo,
    kiemTraNgayThuKhop,
    locDanhMucTheoTuyen,
    timKetQuaTabPhuHop,
    fetchTableDataCached,
    clearTableDataCache,
    tongHopTongLuot,
    tachDongThongMinh,
    escapeXmlSvg,
    taoSoDoTuyenSVG,
    todayVN,
    shiftDate,
    isRestLabel,
    isStandbyLabel,
    isSundayRestLabel,
    normBks,
    shortSlot,
    fetchXepNot,
    classifyRosterChip
  };
})(window);
