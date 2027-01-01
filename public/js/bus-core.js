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

  global.BusCore = {
    chuanHoaGio,
    chuyenPhut,
    phanTichPhutGio,
    dinhDangGioChuH,
    phanTichDuLieuBieuDo,
    phanTichBangNgang,
    tinhThoiGianHoatDongVaTanSuat
  };
})(window);
