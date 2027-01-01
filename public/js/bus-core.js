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
    timKetQuaTabPhuHop
  };
})(window);
