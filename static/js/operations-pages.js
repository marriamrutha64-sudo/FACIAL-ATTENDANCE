(() => {
  const timesheetTable = document.getElementById("timesheet-table");

  if (timesheetTable) {
    const rows = Array.from(timesheetTable.querySelectorAll("[data-timesheet-row]"));
    const dateInput = document.getElementById("timesheet-date");
    const departmentInput = document.getElementById("department-filter");
    const searchInput = document.getElementById("timesheet-search");
    const emptyRow = document.getElementById("timesheet-empty");
    const countLabel = document.getElementById("timesheet-count");
    const exportButton = document.getElementById("timesheet-export");
    const chart = document.getElementById("week-chart");
    const chartCaption = document.getElementById("chart-caption");
    const viewButtons = Array.from(document.querySelectorAll("[data-time-view]"));

    const toMinutes = value => {
      if (!value) return null;
      const [hours, minutes] = value.split(":").map(Number);
      return hours * 60 + minutes;
    };

    const formatHours = minutes => {
      const hours = Math.floor(minutes / 60);
      const remainder = minutes % 60;
      return `${hours}h ${String(remainder).padStart(2, "0")}m`;
    };

    const formatClockTime = minutes => {
      const hour = Math.floor(minutes / 60) % 24;
      const minute = minutes % 60;
      const displayHour = hour % 12 || 12;
      return `${String(displayHour).padStart(2, "0")}:${String(minute).padStart(2, "0")} ${hour < 12 ? "AM" : "PM"}`;
    };

    rows.forEach(row => {
      const checkIn = toMinutes(row.dataset.checkIn);
      const checkOut = toMinutes(row.dataset.checkOut);
      const duration = checkIn !== null && checkOut !== null ? Math.max(0, checkOut - checkIn) : 0;
      row.querySelector(".hours-value").textContent = formatHours(duration);

      const checkoutCell = row.querySelector(".checkout-value");
      if (checkIn !== null && checkOut === null) {
        checkoutCell.className = "status-pill status-still-inside";
        checkoutCell.textContent = "Still Inside";
      }
    });

    const allMinutes = rows.reduce((total, row) => {
      const checkIn = toMinutes(row.dataset.checkIn);
      const checkOut = toMinutes(row.dataset.checkOut);
      return total + (checkIn !== null && checkOut !== null ? Math.max(0, checkOut - checkIn) : 0);
    }, 0);
    document.getElementById("monthly-hours").textContent = formatHours(allMinutes);

    const applyFilters = () => {
      const selectedDate = dateInput.value;
      const department = departmentInput.value;
      const query = searchInput.value.trim().toLowerCase();
      const visibleRows = [];

      rows.forEach(row => {
        const matches = row.dataset.date === selectedDate
          && (!department || row.dataset.department === department)
          && (!query || `${row.dataset.name} ${row.dataset.id}`.toLowerCase().includes(query));
        row.hidden = !matches;
        if (matches) visibleRows.push(row);
      });

      emptyRow.hidden = visibleRows.length > 0;
      countLabel.textContent = `${visibleRows.length} ${visibleRows.length === 1 ? "record" : "records"}`;

      const totalMinutes = visibleRows.reduce((total, row) => {
        const checkIn = toMinutes(row.dataset.checkIn);
        const checkOut = toMinutes(row.dataset.checkOut);
        return total + (checkIn !== null && checkOut !== null ? Math.max(0, checkOut - checkIn) : 0);
      }, 0);
      const checkIns = visibleRows
        .map(row => toMinutes(row.dataset.checkIn))
        .filter(value => value !== null);
      const presentCount = visibleRows.filter(row => row.dataset.status !== "Absent").length;
      const lateCount = visibleRows.filter(row => row.dataset.status === "Late").length;
      const absentCount = visibleRows.filter(row => row.dataset.status === "Absent").length;

      document.getElementById("summary-present").textContent = presentCount;
      document.getElementById("summary-hours").textContent = formatHours(totalMinutes);
      document.getElementById("summary-average").textContent = checkIns.length
        ? formatClockTime(Math.floor(checkIns.reduce((sum, value) => sum + value, 0) / checkIns.length))
        : "—";
      document.getElementById("summary-late").textContent = lateCount;
      document.getElementById("summary-absent").textContent = absentCount;

      const todayColumn = chart.querySelector('[data-day-bar][data-today="true"]');
      if (todayColumn) {
        const fill = todayColumn.querySelector(".chart-track i");
        const value = todayColumn.querySelector(".chart-value");
        const isSelectedDay = selectedDate === "2026-11-26";
        const dayMinutes = isSelectedDay ? totalMinutes : 0;
        fill.style.height = `${Math.min(100, (dayMinutes / (24 * 60)) * 100)}%`;
        value.textContent = dayMinutes ? formatHours(dayMinutes) : "—";
      }
    };

    [dateInput, departmentInput, searchInput].forEach(input => {
      input.addEventListener("input", applyFilters);
      input.addEventListener("change", applyFilters);
    });

    exportButton.addEventListener("click", () => {
      const headers = ["Name", "ID", "Class / Department", "Check-in Time", "Check-out Time", "Total Hours", "Status"];
      const visibleRows = rows.filter(row => !row.hidden);
      const data = visibleRows.map(row => [
        row.dataset.name,
        row.dataset.id,
        row.dataset.department,
        row.cells[4].textContent.trim(),
        row.querySelector(".checkout-value").textContent.trim(),
        row.querySelector(".hours-value").textContent.trim(),
        row.dataset.status
      ]);
      const escapeCsv = value => `"${String(value).replace(/"/g, '""')}"`;
      const csv = [headers, ...data].map(line => line.map(escapeCsv).join(",")).join("\r\n");
      const url = URL.createObjectURL(new Blob([csv], {type: "text/csv;charset=utf-8"}));
      const link = document.createElement("a");
      link.href = url;
      link.download = `timesheet-${dateInput.value || "sample"}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    });

    viewButtons.forEach(button => {
      button.addEventListener("click", () => {
        const view = button.dataset.timeView;
        viewButtons.forEach(item => {
          const selected = item === button;
          item.classList.toggle("is-selected", selected);
          item.setAttribute("aria-pressed", String(selected));
        });
        chart.classList.toggle("is-daily", view === "daily");
        chart.querySelectorAll("[data-day-bar]").forEach(column => {
          column.hidden = view === "daily" && column.dataset.today !== "true";
        });
        chartCaption.textContent = view === "daily"
          ? "Daily sample · 26 Nov 2026"
          : "Last 7 days · sample data only for 26 Nov";
      });
    });

    applyFilters();
  }

  const activityTimeline = document.getElementById("activity-timeline");
  if (activityTimeline) {
    const items = Array.from(activityTimeline.querySelectorAll("[data-activity-item]"));
    const filterButtons = Array.from(document.querySelectorAll("[data-activity-filter]"));
    const searchInput = document.getElementById("activity-search");
    const emptyMessage = document.getElementById("activity-empty");
    const countLabel = document.getElementById("activity-count");
    const loadMore = document.getElementById("load-more");
    let activeFilter = "all";

    const applyActivityFilters = () => {
      const query = searchInput.value.trim().toLowerCase();
      let visibleCount = 0;

      items.forEach(item => {
        const matchesFilter = activeFilter === "all" || item.dataset.category === activeFilter;
        const searchableText = `${item.dataset.search} ${item.textContent}`.toLowerCase();
        const matchesQuery = !query || searchableText.includes(query);
        item.hidden = !(matchesFilter && matchesQuery);
        if (!item.hidden) visibleCount += 1;
      });

      emptyMessage.hidden = visibleCount > 0;
      countLabel.textContent = `${visibleCount} ${visibleCount === 1 ? "event" : "events"}`;
    };

    filterButtons.forEach(button => {
      button.addEventListener("click", () => {
        activeFilter = button.dataset.activityFilter;
        filterButtons.forEach(item => {
          const selected = item === button;
          item.classList.toggle("is-selected", selected);
          item.setAttribute("aria-pressed", String(selected));
        });
        applyActivityFilters();
      });
    });

    searchInput.addEventListener("input", applyActivityFilters);

    loadMore.addEventListener("click", () => {
      loadMore.disabled = true;
      loadMore.textContent = "All sample events shown";
    });

    applyActivityFilters();
  }
})();
