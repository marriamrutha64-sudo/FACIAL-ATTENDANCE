(() => {
  const modal = document.getElementById("takeAttendanceModal");
  if (!modal) return;

  const video = document.getElementById("my-attendance-video");
  const videoView = document.getElementById("my-attendance-camera-view");
  const placeholder = document.getElementById("my-attendance-camera-placeholder");
  const overlay = document.getElementById("face-overlay");
  const status = document.getElementById("my-attendance-camera-status");
  const captureButton = document.getElementById("capture-attendance-face");
  const markButton = document.getElementById("mark-attendance-present");
  const studentId = Number(modal.dataset.studentId);
  const studentName = modal.dataset.studentName;
  const studentNumber = modal.dataset.studentNumber;
  const studentPhoto = modal.dataset.studentPhoto;
  const markUrl = modal.dataset.markUrl;
  const todayRecord = document.getElementById("today-attendance-record");
  const todayDetails = document.getElementById("today-attendance-details");
  const history = document.getElementById("attendance-history");
  const modalInstance = bootstrap.Modal.getOrCreateInstance(modal);
  const context = overlay.getContext("2d");
  let stream;
  let scanning = false;
  let detectionInProgress = false;
  let latestDescriptor;
  let capturedDescriptor;
  let scanTimer;

  function setStatus(message, tone) {
    status.textContent = message;
    status.classList.remove("text-secondary", "text-success", "text-danger");
    status.classList.add(tone === "success" ? "text-success"
      : tone === "error" ? "text-danger" : "text-secondary");
  }

  function stopScanning() {
    scanning = false;
    if (scanTimer) {
      window.clearTimeout(scanTimer);
      scanTimer = null;
    }
  }

  function stopCamera() {
    stopScanning();
    if (stream) stream.getTracks().forEach(track => track.stop());
    stream = null;
    video.srcObject = null;
    videoView.classList.add("d-none");
    placeholder.classList.remove("d-none");
    context.clearRect(0, 0, overlay.width, overlay.height);
    latestDescriptor = null;
  }

  function resetCapture() {
    capturedDescriptor = null;
    captureButton.disabled = true;
    markButton.disabled = true;
  }

  function makeCell(content, className) {
    const cell = document.createElement("td");
    if (className) cell.className = className;
    cell.textContent = content;
    return cell;
  }

  function updateAttendancePage(result) {
    const todayRow = document.createElement("tr");
    const photoCell = document.createElement("td");
    if (studentPhoto) {
      const photo = document.createElement("img");
      photo.className = "today-attendance-photo";
      photo.src = studentPhoto;
      photo.alt = studentName;
      photoCell.appendChild(photo);
    } else {
      const avatar = document.createElement("span");
      avatar.className = "avatar avatar-placeholder";
      avatar.textContent = studentName.slice(0, 1);
      photoCell.appendChild(avatar);
    }
    todayRow.append(
      photoCell,
      makeCell(studentName, "fw-semibold"),
      makeCell(studentNumber),
      makeCell(result.date),
      makeCell(result.time || "—")
    );
    const todayStatusCell = document.createElement("td");
    const todayBadge = document.createElement("span");
    todayBadge.className = `badge status-${result.status.toLowerCase()}`;
    todayBadge.textContent = result.status;
    todayStatusCell.appendChild(todayBadge);
    todayRow.appendChild(todayStatusCell);
    todayDetails.replaceChildren(todayRow);
    todayRecord.classList.remove("d-none");

    const emptyRow = document.getElementById("attendance-history-empty");
    if (emptyRow) emptyRow.remove();
    const existingRow = Array.from(history.rows).find(row =>
      row.cells[0] && row.cells[0].textContent === result.date
    );
    const historyRow = document.createElement("tr");
    historyRow.append(
      makeCell(result.date),
      makeCell(result.time || "—")
    );
    const historyStatusCell = document.createElement("td");
    const historyBadge = document.createElement("span");
    historyBadge.className = `badge status-${result.status.toLowerCase()}`;
    historyBadge.textContent = result.status;
    historyStatusCell.appendChild(historyBadge);
    historyRow.appendChild(historyStatusCell);
    if (existingRow) existingRow.replaceWith(historyRow);
    else history.prepend(historyRow);
  }

  function scheduleScan() {
    if (scanning) scanTimer = window.setTimeout(scanFrame, 250);
  }

  async function scanFrame() {
    if (!scanning || detectionInProgress) return;
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
      scheduleScan();
      return;
    }
    detectionInProgress = true;
    try {
      if (overlay.width !== video.videoWidth || overlay.height !== video.videoHeight) {
        overlay.width = video.videoWidth;
        overlay.height = video.videoHeight;
      }
      context.clearRect(0, 0, overlay.width, overlay.height);
      const detections = await faceapi.detectAllFaces(
        video, new faceapi.TinyFaceDetectorOptions({inputSize: 320, scoreThreshold: 0.5})
      ).withFaceLandmarks().withFaceDescriptors();
      latestDescriptor = null;
      if (detections.length === 1) {
        const detection = detections[0];
        const box = detection.detection.box;
        context.strokeStyle = "#35d17b";
        context.lineWidth = Math.max(3, overlay.width / 240);
        context.strokeRect(box.x, box.y, box.width, box.height);
        latestDescriptor = Array.from(detection.descriptor);
        captureButton.disabled = false;
        setStatus("Face detected. Select Capture to continue.");
      } else {
        captureButton.disabled = true;
        setStatus(detections.length
          ? "Only one face should be visible in the camera."
          : "Center your face in the camera.");
      }
    } catch (error) {
      stopScanning();
      setStatus(error.message || "Face scanning failed. Close and reopen the camera.", "error");
    } finally {
      detectionInProgress = false;
      scheduleScan();
    }
  }

  async function startCamera() {
    stopCamera();
    resetCapture();
    setStatus("Requesting camera access…");
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error("Camera access requires HTTPS or localhost in a supported browser.");
      }
      const cameraRequest = navigator.mediaDevices.getUserMedia({
        video: {facingMode: "user"}
      });
      stream = await cameraRequest;
      video.srcObject = stream;
      await video.play();
      videoView.classList.remove("d-none");
      placeholder.classList.add("d-none");
      await window.smartAttendLoadFaceModels(message => setStatus(message));
      scanning = true;
      setStatus("Camera ready. Center your face in the frame.");
      scanFrame();
    } catch (error) {
      stopCamera();
      setStatus(error.message || "Unable to open the camera. Allow camera permission and try again.", "error");
    }
  }

  captureButton.addEventListener("click", async () => {
    if (!latestDescriptor) {
      setStatus("No clear face detected. Center your face and try again.", "error");
      return;
    }
    captureButton.disabled = true;
    try {
      const detections = await faceapi.detectAllFaces(
        video, new faceapi.TinyFaceDetectorOptions({inputSize: 320, scoreThreshold: 0.5})
      ).withFaceLandmarks().withFaceDescriptors();
      if (detections.length !== 1) {
        latestDescriptor = null;
        setStatus(detections.length
          ? "Only one face should be visible. Try Capture again."
          : "Face moved out of frame. Center your face and try again.", "error");
        return;
      }
      capturedDescriptor = Array.from(detections[0].descriptor);
      stopScanning();
      markButton.disabled = false;
      setStatus("Face captured. Select Mark Present to verify attendance.", "success");
    } catch (error) {
      setStatus(error.message || "Could not capture the face. Please try again.", "error");
    } finally {
      if (scanning) captureButton.disabled = !latestDescriptor;
      else captureButton.disabled = false;
    }
  });

  markButton.addEventListener("click", async () => {
    if (!capturedDescriptor) {
      setStatus("Capture your face before marking attendance.", "error");
      return;
    }
    markButton.disabled = true;
    captureButton.disabled = true;
    setStatus("Verifying your face and marking attendance…");
    try {
      const response = await fetch(markUrl, {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        credentials: "same-origin",
        body: JSON.stringify({
          student_id: studentId,
          face_descriptor: capturedDescriptor
        })
      });
      const result = await response.json();
      if (!response.ok || !result.ok) {
        if (response.status === 403
            && result.error === "Face does not match the selected student.") {
          resetCapture();
          scanning = true;
          scheduleScan();
        }
        throw new Error(result.error || `Attendance request failed (HTTP ${response.status}).`);
      }
      updateAttendancePage(result);
      modalInstance.hide();
    } catch (error) {
      setStatus(error.message || "Unable to mark attendance. Please try again.", "error");
      if (!capturedDescriptor) captureButton.disabled = !latestDescriptor;
      markButton.disabled = !capturedDescriptor;
    }
  });

  modal.addEventListener("show.bs.modal", startCamera);
  modal.addEventListener("hidden.bs.modal", () => {
    stopCamera();
    resetCapture();
  });
  window.addEventListener("beforeunload", stopCamera);
})();
