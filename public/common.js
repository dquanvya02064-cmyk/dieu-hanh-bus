/* =========================================================
   DIEU-HANH-BUS — COMMON JS HELPERS (index & admin)
   Dùng chung cho xử lý ngày giờ VN (UTC+7), XSS và format
   ========================================================= */
window.BusCommon = {
  // Lấy ngày hôm nay theo giờ Việt Nam (UTC+7) dạng YYYY-MM-DD
  getTodayVN: function () {
    const now = new Date();
    const vnTime = new Date(now.getTime() + (7 * 60 + now.getTimezoneOffset()) * 60000);
    const y = vnTime.getFullYear();
    const m = String(vnTime.getMonth() + 1).padStart(2, '0');
    const d = String(vnTime.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  },

  // Chuyển dd/mm/yyyy -> yyyy-mm-dd (trả về null nếu không đúng định dạng)
  dmyToIso: function (dmy) {
    const m = String(dmy || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (!m) return null;
    return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  },

  // Chuyển yyyy-mm-dd -> dd/mm/yyyy
  isoToDmy: function (iso) {
    const m = String(iso || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return String(iso || '');
    return `${m[3]}/${m[2]}/${m[1]}`;
  },

  // Kiểm tra ngày dd/mm/yyyy có lớn hơn hôm nay (giờ VN) hay không
  isFutureDmy: function (dmy) {
    const iso = this.dmyToIso(dmy);
    if (!iso) return false;
    return iso > this.getTodayVN();
  },

  // Escape ký tự HTML đặc biệt chống vỡ giao diện / XSS
  escapeHtml: function (str) {
    return String(str || '').replace(/[&<>"']/g, function (m) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[m];
    });
  },

  // Sắp xếp danh sách lịch thông báo theo thời gian bắt đầu -> kết thúc
  sortByScheduleTime: function (list) {
    if (!Array.isArray(list)) return [];
    return list.slice().sort(function (a, b) {
      const sa = String((a && a.tuNgay) || '') + ' ' + String((a && a.tuGio) || '00:00');
      const sb = String((b && b.tuNgay) || '') + ' ' + String((b && b.tuGio) || '00:00');
      if (sa !== sb) return sa.localeCompare(sb);
      const ea = String((a && a.denNgay) || '') + ' ' + String((a && a.denGio) || '23:59');
      const eb = String((b && b.denNgay) || '') + ' ' + String((b && b.denGio) || '23:59');
      return ea.localeCompare(eb);
    });
  }
};

(function () {
  var themeStorageKey = 'admin-theme';
  var root = document.documentElement;

  if (localStorage.getItem(themeStorageKey) === 'dark') {
    root.classList.add('dark-mode');
  }

  function updateThemeButton(button) {
    var isDark = root.classList.contains('dark-mode');
    button.setAttribute('aria-pressed', String(isDark));
    button.setAttribute('aria-label', isDark ? 'Chuyển sang giao diện sáng' : 'Chuyển sang giao diện tối');
    button.innerHTML = '<span aria-hidden="true">' + (isDark ? '☀' : '☾') + '</span> ' + (isDark ? 'Giao diện sáng' : 'Giao diện tối');
  }

  window.toggleBusTheme = function () {
    var isDark = root.classList.toggle('dark-mode');
    localStorage.setItem(themeStorageKey, isDark ? 'dark' : 'light');
    var button = document.getElementById('busThemeToggle');
    if (button) updateThemeButton(button);
  };

  document.addEventListener('DOMContentLoaded', function () {
    var button = document.getElementById('busThemeToggle');
    if (!button) {
      var nav = document.querySelector('body > header nav');
      if (!nav || !nav.parentElement) return;
      button = document.createElement('button');
      button.type = 'button';
      button.id = 'busThemeToggle';
      button.className = 'bus-theme-toggle';
      nav.parentElement.insertBefore(button, nav);
    }

    button.addEventListener('click', window.toggleBusTheme);
    updateThemeButton(button);
  });
})();

// Tự động đồng bộ hiệu ứng tô sáng dòng đang sửa trên mọi bảng trong admin
document.addEventListener('click', function (e) {
  var btn = e.target.closest('button');
  if (!btn) return;
  var tr = btn.closest('tr');
  var table = btn.closest('table');
  if (!tr || !table) return;
  var text = (btn.innerText || '').trim().toLowerCase();
  if (text === 'sửa' || text.indexOf('chỉnh sửa') !== -1) {
    table.querySelectorAll('tbody tr.dh-row-editing').forEach(function (r) {
      r.classList.remove('dh-row-editing');
    });
    tr.classList.add('dh-row-editing');
  }
});
