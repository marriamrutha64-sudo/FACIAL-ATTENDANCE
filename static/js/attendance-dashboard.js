(() => {
  const app = document.getElementById("attendance-app");
  if (!app) return;

  const sidebar = document.getElementById("attendance-sidebar");
  const collapseButton = document.getElementById("sidebar-collapse");
  const mobileToggle = document.getElementById("sidebar-mobile-toggle");
  const backdrop = document.getElementById("attendance-mobile-backdrop");
  const search = document.getElementById("attendance-search");
  const statusFilter = document.getElementById("status-filter");
  const grid = document.getElementById("student-attendance-grid");
  const pageButtons = document.getElementById("page-buttons");
  const pageSize = document.getElementById("page-size");
  const paginationCount = document.getElementById("pagination-count");
  const monthSelect = document.getElementById("attendance-month");
  const modal = document.getElementById("gridAttendanceModal");
  const cameraSelect = document.getElementById("camera-student-select");
  const cameraStatus = document.getElementById("grid-camera-status");
  const video = document.getElementById("grid-camera-video");
  const videoView = document.getElementById("grid-camera-view");
  const placeholder = document.getElementById("grid-camera-placeholder");
  const overlay = document.getElementById("grid-camera-overlay");
  const captureButton = document.getElementById("grid-capture-button");
  const markButton = document.getElementById("grid-mark-button");
  const history = document.getElementById("full-attendance-history");
  const modalInstance = bootstrap.Modal.getOrCreateInstance(modal);
  const canvasContext = overlay.getContext("2d");
  const rows = Array.from(grid.querySelectorAll(".student-grid-row"));
  const students = new Map(rows.map(row => [row.dataset.memberId, {
    id: Number(row.dataset.memberId),
    name: row.dataset.memberName,
    number: row.dataset.memberNumber,
    photo: row.dataset.memberPhoto,
    row
  }]));
  const toast = document.getElementById("attendance-toast");
  let currentPage = 1;
  let timer;
  let stream;
  let roster = [];
  let selectedStudent;
  let selectedFace;
  let latestDescriptor;
  let capturedDescriptor;
  let scanning = false;
  let detecting = false;
  let submitting = false;
  let cameraRequestId = 0;
  let toastTimer;

  function showToast(message) {
    toast.textContent = message;
    toast.classList.remove("d-none");
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => toast.classList.add("d-none"), 3200);
  }

  function setCameraStatus(message, tone) {
    cameraStatus.textContent = message;
    cameraStatus.classList.remove("error", "success");
    if (tone) cameraStatus.classList.add(tone);
  }

  function profileImage(student, className) {
    if (student.photo) {
      const image = document.createElement("img");
      image.className = className;
      image.src = student.photo;
      image.alt = "";
      return image;
    }
    const avatar = document.createElement("span");
    avatar.className = `${className} photo-placeholder`;
    avatar.textContent = student.name.slice(0, 1);
    return avatar;
  }

  function updateSelectedStudent() {
    selectedStudent = students.get(cameraSelect.value);
    selectedFace = roster.find(member => String(member.id) === cameraSelect.value);
    latestDescriptor = null;
    capturedDescriptor = null;
    captureButton.disabled = true;
    markButton.disabled = true;
    document.getElementById("captured-attendance-details").classList.add("d-none");

    const photo = document.getElementById("selected-student-photo");
    photo.replaceChildren();
    const nameLabel = document.getElementById("selected-student-name");
    const numberLabel = document.getElementById("selected-student-number");
    if (!selectedStudent) {
      photo.textContent = "?";
      nameLabel.textContent = "Select a student";
      numberLabel.textContent = "Student details appear here";
      setCameraStatus("Choose a student to scan their face.");
      return;
    }
    const selectedPhoto = profileImage(selectedStudent, "modal-profile-image");
    photo.replaceChildren(selectedPhoto);
    nameLabel.textContent = selectedStudent.name;
    numberLabel.textContent = `Student ID: ${selectedStudent.number}`;
    if (!selectedFace && roster.length) {
      setCameraStatus("This student has no enrolled face scan. Enroll a face before taking attendance.", "error");
    } else if (scanning) {
      setCameraStatus("Center the selected student's face in the frame.");
    }
  }

  function filteredRows() {
    const query = search.value.trim().toLocaleLowerCase();
    const selectedStatus = statusFilter.value;
    return rows.filter(row => {
      const nameMatches = !query
        || `${row.dataset.memberName} ${row.dataset.memberNumber}`.toLocaleLowerCase().includes(query);
      const statusMatches = !selectedStatus
        || Array.from(row.querySelectorAll(".status-dot"))
          .some(dot => dot.dataset.status === selectedStatus);
      return nameMatches && statusMatches;
    });
  }

  function createPageButton(label, page, disabled, active) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.disabled = disabled;
    if (active) button.classList.add("active");
    if (!disabled && page) {
      button.addEventListener("click", () => {
        currentPage = page;
        renderGrid();
      });
    }
    return button;
  }

  function renderPagination(total, pageCount, start, end) {
    pageButtons.replaceChildren();
    pageButtons.appendChild(createPageButton("‹", Math.max(1, currentPage - 1), currentPage === 1, false));
    const visiblePages = pageCount <= 5
      ? Array.from({length: pageCount}, (_, index) => index + 1)
      : [1, 2, 3, "…", pageCount];
    visiblePages.forEach(page => {
      if (page === "…") {
        const ellipsis = document.createElement("span");
        ellipsis.className = "page-ellipsis";
        ellipsis.textContent = "…";
        pageButtons.appendChild(ellipsis);
      } else {
        pageButtons.appendChild(createPageButton(
          String(page), page, false, page === currentPage
        ));
      }
    });
    pageButtons.appendChild(createPageButton("›", Math.min(pageCount, currentPage + 1), currentPage === pageCount, false));
    paginationCount.textContent = `Showing ${start} to ${end} of ${total} entries`;
  }

  function renderGrid() {
    const filtered = filteredRows();
    const size = Number(pageSize.value);
    const pageCount = Math.max(1, Math.ceil(filtered.length / size));
    currentPage = Math.min(currentPage, pageCount);
    const first = (currentPage - 1) * size;
    const visible = new Set(filtered.slice(first, first + size));
    rows.forEach(row => {
      row.hidden = !visible.has(row);
    });
    let emptyRow = document.getElementById("no-students-row");
    if (!emptyRow && !filtered.length) {
      emptyRow = document.createElement("tr");
      emptyRow.id = "no-students-row";
      const cell = document.createElement("td");
      cell.className = "no-students-message";
      cell.colSpan = document.querySelectorAll(".date-heading").length + 3;
      emptyRow.appendChild(cell);
      grid.appendChild(emptyRow);
    }
    if (emptyRow) {
      emptyRow.hidden = filtered.length > 0;
      emptyRow.querySelector("td").textContent = rows.length
        ? "No students match these filters."
        : "No students have been registered in this organization yet.";
    }
    const start = filtered.length ? first + 1 : 0;
    const end = Math.min(first + size, filtered.length);
    renderPagination(filtered.length, pageCount, start, end);
  }

  function setDotState(dot, date, time, status) {
    const colorClass = status === "Present" ? "attended"
      : status === "Absent" ? "absent"
      : status === "Late" ? "late"
      : status === "Time off" ? "time-off"
      : status === "Currently Working" ? "working" : "no-data";
    dot.classList.remove("attended", "absent", "late", "time-off", "working", "no-data");
    dot.classList.add(colorClass);
    dot.dataset.date = date;
    dot.dataset.time = time || "—";
    dot.dataset.status = status;
    dot.title = `Open camera for ${selectedStudent.name} · ${date} · ${time || "—"} · ${status}`;
    dot.setAttribute("aria-label", `Open attendance camera for ${selectedStudent.name}. ${date}, ${status}`);
  }

  function updateGrid(result) {
    const dots = Array.from(selectedStudent.row.querySelectorAll(".status-dot"));
    let dot = dots.find(item => item.dataset.date === result.date);

    if (!dot) {
      const heading = document.createElement("th");
      heading.className = "date-heading";
      heading.dataset.date = result.date;
      heading.textContent = result.date.slice(-2);
      document.querySelector(".attendance-grid thead tr").appendChild(heading);
      rows.forEach(row => {
        const cell = document.createElement("td");
        cell.className = "attendance-day-cell";
        const newDot = document.createElement("button");
        newDot.type = "button";
        newDot.className = "status-dot no-data";
        newDot.dataset.date = result.date;
        newDot.dataset.status = "No data";
        newDot.dataset.time = "—";
        const student = students.get(row.dataset.memberId);
        newDot.title = `Open camera for ${student.name} · ${result.date} · — · No data`;
        newDot.setAttribute("aria-label", `Open attendance camera for ${student.name}. ${result.date}, No data`);
        cell.appendChild(newDot);
        row.appendChild(cell);
      });
      dot = selectedStudent.row.querySelector(".attendance-day-cell:last-child .status-dot");
    }
    if (dot) setDotState(dot, result.date, result.time, result.status);
  }

  function makeHistoryCell(text) {
    const cell = document.createElement("td");
    cell.textContent = text;
    return cell;
  }

  function updateHistory(result) {
    const previous = history.querySelector(
      `[data-history-member="${selectedStudent.id}"][data-history-date="${result.date}"]`
    );
    if (previous) previous.remove();
    const emptyRow = document.getElementById("history-empty");
    if (emptyRow) emptyRow.remove();

    const row = document.createElement("tr");
    row.dataset.historyMember = selectedStudent.id;
    row.dataset.historyDate = result.date;
    const studentCell = document.createElement("td");
    studentCell.className = "history-student";
    studentCell.append(profileImage(selectedStudent, "student-photo"));
    studentCell.append(document.createTextNode(selectedStudent.name));
    row.append(
      studentCell,
      makeHistoryCell(selectedStudent.number),
      makeHistoryCell(result.date),
      makeHistoryCell(result.time || "—")
    );
    const statusCell = document.createElement("td");
    const badge = document.createElement("span");
    badge.className = `history-status ${result.status.toLowerCase().replace(/\s+/g, "-")}`;
    badge.textContent = result.status;
    statusCell.appendChild(badge);
    row.appendChild(statusCell);
    history.prepend(row);
  }

  function updateConfirmation(result) {
    const photo = document.getElementById("confirmation-photo");
    photo.replaceChildren(profileImage(selectedStudent, "confirmation-photo"));
    if (!selectedStudent.photo) {
      photo.firstElementChild.classList.add("confirmation-photo-placeholder");
    }
    document.getElementById("confirmation-name").textContent = selectedStudent.name;
    document.getElementById("confirmation-meta").textContent =
      `ID ${selectedStudent.number} · ${result.date} · ${result.time || "—"}`;
    const confirmationBadge = document.querySelector(".confirmation-badge");
    confirmationBadge.textContent = result.status;
    confirmationBadge.classList.toggle("late", result.status === "Late");
    document.getElementById("attendance-confirmation").classList.remove("d-none");
    document.getElementById("captured-photo-label").textContent = selectedStudent.photo ? "Photo captured" : selectedStudent.name.slice(0, 1);
    document.getElementById("captured-name-label").textContent = selectedStudent.name;
    document.getElementById("captured-id-label").textContent = selectedStudent.number;
    document.getElementById("captured-date-label").textContent = result.date;
    document.getElementById("captured-time-label").textContent = result.time || "—";
  }

  async function refreshLegacyList() {
    const response = await fetch("{{ url_for('camera_status', org_id=org_id) }}", {
      credentials: "same-origin"
    });
    const result = await response.json();
    if (!response.ok) {
      throw new Error(result.error || `Attendance status failed (HTTP ${response.status}).`);
    }
    const list = document.getElementById("marked-list");
    if (!list) return;
    list.replaceChildren();
    if (!result.members.length) {
      const row = document.createElement("tr");
      const cell = makeHistoryCell("No attendance marked yet.");
      cell.colSpan = 6;
      cell.className = "text-center text-secondary py-4";
      row.appendChild(cell);
      list.appendChild(row);
      return;
    }
    result.members.forEach(member => {
      const row = document.createElement("tr");
      const photoCell = document.createElement("td");
      if (member.photo) {
        const image = document.createElement("img");
        image.className = "avatar";
        image.src = member.photo;
        image.alt = "";
        photoCell.appendChild(image);
      } else {
        const avatar = document.createElement("span");
        avatar.className = "avatar avatar-placeholder";
        avatar.textContent = member.name.slice(0, 1);
        photoCell.appendChild(avatar);
      }
      const nameCell = makeHistoryCell(member.name);
      nameCell.className = "fw-semibold";
      row.append(
        photoCell,
        nameCell,
        makeHistoryCell(member.id),
        makeHistoryCell(member.department || "—"),
        makeHistoryCell(member.time || "—")
      );
      const statusCell = document.createElement("td");
      const badge = document.createElement("span");
      badge.className = `badge status-${member.status.toLowerCase()}`;
      badge.textContent = member.status;
      statusCell.appendChild(badge);
      row.appendChild(statusCell);
      list.appendChild(row);
    });
    const count = document.querySelector(".legacy-camera-content .badge.text-bg-light");
    if (count) count.textContent = `${result.members.length} members`;
  }

  function stopGridCamera() {
    cameraRequestId += 1;
    scanning = false;
    detecting = false;
    if (timer) {
      window.clearTimeout(timer);
      timer = null;
    }
    if (stream) stream.getTracks().forEach(track => track.stop());
    stream = null;
    video.srcObject = null;
    videoView.classList.add("d-none");
    placeholder.classList.remove("d-none");
    canvasContext.clearRect(0, 0, overlay.width, overlay.height);
    latestDescriptor = null;
    capturedDescriptor = null;
    captureButton.disabled = true;
    markButton.disabled = true;
  }

  function drawFace(detection, matched) {
    if (overlay.width !== video.videoWidth || overlay.height !== video.videoHeight) {
      overlay.width = video.videoWidth;
      overlay.height = video.videoHeight;
    }
    canvasContext.clearRect(0, 0, overlay.width, overlay.height);
    if (!detection) return;
    const box = detection.detection.box;
    canvasContext.strokeStyle = matched ? "#35c494" : "#ef666d";
    canvasContext.lineWidth = Math.max(3, overlay.width / 240);
    canvasContext.strokeRect(box.x, box.y, box.width, box.height);
  }

  async function scanFrame() {
    if (!scanning) return;
    if (detecting || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
      timer = window.setTimeout(scanFrame, 250);
      return;
    }
    detecting = true;
    try {
      const detections = await faceapi.detectAllFaces(
        video, new faceapi.TinyFaceDetectorOptions({inputSize: 320, scoreThreshold: 0.5})
      ).withFaceLandmarks().withFaceDescriptors();
      if (detections.length !== 1) {
        latestDescriptor = null;
        captureButton.disabled = true;
        drawFace(null, false);
        setCameraStatus(detections.length
          ? "Only one face should be visible in the frame."
          : "Center the selected student's face in the frame.");
      } else if (!selectedFace) {
        latestDescriptor = null;
        captureButton.disabled = true;
        drawFace(detections[0], false);
        setCameraStatus("Choose a student to check the face match.");
      } else {
        const descriptor = detections[0].descriptor;
        const distance = faceapi.euclideanDistance(
          descriptor, new Float32Array(selectedFace.descriptor)
        );
        const matched = distance < 0.5;
        latestDescriptor = matched ? Array.from(descriptor) : null;
        captureButton.disabled = !matched;
        drawFace(detections[0], matched);
        setCameraStatus(matched
          ? "Face matched. Select Capture to continue."
          : "The face does not match the selected student.");
        if (matched) cameraStatus.classList.add("success");
        else cameraStatus.classList.add("error");
      }
    } catch (error) {
      scanning = false;
      setCameraStatus(error.message || "Face scanning failed. Close and reopen the camera.", "error");
    } finally {
      detecting = false;
      if (scanning) timer = window.setTimeout(scanFrame, 250);
    }
  }

  async function startGridCamera() {
    stopGridCamera();
    const requestId = ++cameraRequestId;
    setCameraStatus("Requesting camera access…");
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error("Camera access requires HTTPS or localhost in a supported browser.");
      }
      const cameraStream = await navigator.mediaDevices.getUserMedia({
        video: {facingMode: "user"},
        audio: false
      });
      if (requestId !== cameraRequestId) {
        cameraStream.getTracks().forEach(track => track.stop());
        return;
      }
      stream = cameraStream;
      video.srcObject = stream;
      await video.play();
      videoView.classList.remove("d-none");
      placeholder.classList.add("d-none");
      const [rosterResponse] = await Promise.all([
        fetch(app.dataset.rosterUrl, {credentials: "same-origin"}),
        window.smartAttendLoadFaceModels(message => setCameraStatus(message))
      ]);
      if (requestId !== cameraRequestId) return;
      const rosterResult = await rosterResponse.json();
      if (!rosterResponse.ok) {
        throw new Error(rosterResult.error || `Face roster failed (HTTP ${rosterResponse.status}).`);
      }
      roster = rosterResult.members.map(member => ({
        ...member,
        descriptor: Array.from(member.descriptor)
      }));
      updateSelectedStudent();
      if (!roster.length) {
        throw new Error("No enrolled student faces are available. Enroll a face before taking attendance.");
      }
      scanning = true;
      if (!selectedStudent) setCameraStatus("Choose a student to begin face matching.");
      else if (!selectedFace) setCameraStatus("This student has no enrolled face scan.", "error");
      else setCameraStatus("Camera ready. Center the selected student's face in the frame.");
      scanFrame();
    } catch (error) {
      stopGridCamera();
      setCameraStatus(error.message || "Unable to open the camera.", "error");
    }
  }

  async function captureFace() {
    if (!latestDescriptor || !selectedStudent || !selectedFace) {
      setCameraStatus("Wait until the selected student's face is matched.", "error");
      return;
    }
    captureButton.disabled = true;
    try {
      const detections = await faceapi.detectAllFaces(
        video, new faceapi.TinyFaceDetectorOptions({inputSize: 320, scoreThreshold: 0.5})
      ).withFaceLandmarks().withFaceDescriptors();
      if (detections.length !== 1) {
        latestDescriptor = null;
        setCameraStatus("Keep one face centered and select Capture again.", "error");
        return;
      }
      const descriptor = detections[0].descriptor;
      if (faceapi.euclideanDistance(descriptor, new Float32Array(selectedFace.descriptor)) >= 0.5) {
        latestDescriptor = null;
        setCameraStatus("The face does not match the selected student.", "error");
        return;
      }
      capturedDescriptor = Array.from(descriptor);
      markButton.disabled = false;
      setCameraStatus("Face captured. Select Mark Present to save attendance.", "success");
    } catch (error) {
      setCameraStatus(error.message || "Could not capture the face. Please try again.", "error");
    } finally {
      captureButton.disabled = !latestDescriptor;
    }
  }

  async function markPresent() {
    if (!capturedDescriptor || !selectedStudent || submitting) return;
    submitting = true;
    markButton.disabled = true;
    captureButton.disabled = true;
    setCameraStatus("Verifying face and saving attendance…");
    try {
      const response = await fetch(app.dataset.markUrl, {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        credentials: "same-origin",
        body: JSON.stringify({
          user_id: selectedStudent.id,
          org_id: Number(app.dataset.orgId),
          face_descriptor: capturedDescriptor
        })
      });
      const result = await response.json();
      if (!response.ok || !result.ok) {
        throw new Error(result.error || `Attendance request failed (HTTP ${response.status}).`);
      }
      result.date = result.date || new Date().toISOString().slice(0, 10);
      updateGrid(result);
      renderGrid();
      updateHistory(result);
      updateConfirmation(result);
      refreshLegacyList().catch(error => {
        showToast(error.message || "Attendance saved, but the live list could not refresh.");
      });
      modalInstance.hide();
      showToast(result.marked ? "Attendance marked present." : (result.message || "Attendance already marked today."));
    } catch (error) {
      setCameraStatus(error.message || "Unable to mark attendance. Please try again.", "error");
      markButton.disabled = !capturedDescriptor;
    } finally {
      submitting = false;
    }
  }

  function openAttendanceCamera(row) {
    cameraSelect.value = row.dataset.memberId;
    updateSelectedStudent();
    modalInstance.show();
  }

  grid.addEventListener("click", event => {
    const dot = event.target.closest(".status-dot");
    if (!dot) return;
    const row = dot.closest(".student-grid-row");
    if (!row) return;
    event.preventDefault();
    event.stopPropagation();
    openAttendanceCamera(row);
  });

  rows.forEach(row => {
    row.addEventListener("click", event => {
      if (event.target.closest(".student-select, .status-dot")) return;
      openAttendanceCamera(row);
    });
    row.addEventListener("keydown", event => {
      if (event.target.closest(".student-select, .status-dot")) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openAttendanceCamera(row);
      }
    });
  });

  cameraSelect.addEventListener("change", updateSelectedStudent);
  modal.addEventListener("shown.bs.modal", () => {
    const oldVideo = document.getElementById("camera-video");
    if (oldVideo && oldVideo.srcObject) document.getElementById("stop-camera").click();
    startGridCamera();
  });
  modal.addEventListener("hidden.bs.modal", stopGridCamera);
  captureButton.addEventListener("click", captureFace);
  markButton.addEventListener("click", markPresent);

  document.getElementById("add-filter-button").addEventListener("click", () => {
    document.getElementById("filter-panel").classList.toggle("d-none");
  });
  document.getElementById("clear-filter").addEventListener("click", () => {
    statusFilter.value = "";
    search.value = "";
    currentPage = 1;
    renderGrid();
  });
  search.addEventListener("input", () => {
    currentPage = 1;
    renderGrid();
  });
  statusFilter.addEventListener("change", () => {
    currentPage = 1;
    renderGrid();
  });
  pageSize.addEventListener("change", () => {
    currentPage = 1;
    renderGrid();
  });
  monthSelect.addEventListener("change", () => monthSelect.form.submit());
  document.getElementById("previous-month").addEventListener("click", () => {
    monthSelect.selectedIndex = Math.min(monthSelect.selectedIndex + 1, monthSelect.options.length - 1);
    monthSelect.form.submit();
  });
  document.getElementById("dismiss-confirmation").addEventListener("click", () => {
    document.getElementById("attendance-confirmation").classList.add("d-none");
  });

  document.getElementById("sidebar-search").addEventListener("input", event => {
    const query = event.target.value.trim().toLocaleLowerCase();
    sidebar.querySelectorAll(".sidebar-link").forEach(link => {
      link.hidden = !link.textContent.toLocaleLowerCase().includes(query);
    });
  });
  document.querySelectorAll("[data-unavailable]").forEach(button => {
    button.addEventListener("click", () => {
      showToast(`${button.dataset.unavailable} is not available in this SmartAttend workspace.`);
    });
  });
  collapseButton.addEventListener("click", () => {
    if (window.matchMedia("(max-width: 680px)").matches) {
      app.classList.remove("mobile-open");
      return;
    }
    app.classList.toggle("is-collapsed");
    const collapsed = app.classList.contains("is-collapsed");
    collapseButton.textContent = collapsed ? "›" : "‹";
    collapseButton.setAttribute("aria-expanded", String(!collapsed));
    collapseButton.setAttribute("aria-label",
      collapsed ? "Expand sidebar" : "Collapse sidebar");
  });
  function closeMobileSidebar() {
    app.classList.remove("mobile-open");
  }
  mobileToggle.addEventListener("click", () => app.classList.toggle("mobile-open"));
  backdrop.addEventListener("click", closeMobileSidebar);
  document.querySelector(".trial-close").addEventListener("click", event => {
    event.currentTarget.closest(".trial-card").remove();
  });

  renderGrid();
  window.addEventListener("beforeunload", stopGridCamera);
})();
