(() => {
  const loadFaceModels = async onProgress => {
    if (typeof window.smartAttendLoadFaceModels !== "function") {
      throw new Error("Face recognition models could not be loaded.");
    }
    return window.smartAttendLoadFaceModels(onProgress);
  };

  const setStatus = (element, message, tone) => {
    element.textContent = message;
    element.dataset.tone = tone || "";
  };

  const registerForm = document.getElementById("student-register-form");
  if (registerForm) {
    const cameraButton = document.getElementById("enroll-open-camera");
    const captureButton = document.getElementById("enroll-take-photo");
    const cameraBox = document.getElementById("enroll-camera-box");
    const video = document.getElementById("enroll-video");
    const canvas = document.getElementById("enroll-canvas");
    const preview = document.getElementById("enroll-preview");
    const photoInput = document.getElementById("enroll-photo");
    const descriptorInput = document.getElementById("enroll-descriptor");
    const status = document.getElementById("enroll-status");
    let stream;
    let validatedPhoto;
    let submitting = false;

    async function scanPhoto(file) {
      descriptorInput.value = "";
      validatedPhoto = null;
      if (!file) {
        setStatus(status, "Capture or upload a clear face photo.", "error");
        return false;
      }
      setStatus(status, "Checking the photo for one clear face…");
      try {
        await loadFaceModels(message => setStatus(status, message));
        const image = new Image();
        const imageUrl = URL.createObjectURL(file);
        try {
          await new Promise((resolve, reject) => {
            image.onload = resolve;
            image.onerror = () => reject(new Error("The selected file is not a readable image."));
            image.src = imageUrl;
          });
          if (image.naturalWidth < 80 || image.naturalHeight < 80) {
            throw new Error("Please use a clear photo at least 80 × 80 pixels.");
          }
          const detections = await faceapi.detectAllFaces(
            image, new faceapi.TinyFaceDetectorOptions({inputSize: 320, scoreThreshold: 0.5})
          ).withFaceLandmarks().withFaceDescriptors();
          if (detections.length !== 1) {
            throw new Error(detections.length === 0
              ? "No face detected. Use a clear, front-facing photo."
              : "Only one face should be visible in the photo.");
          }
          descriptorInput.value = JSON.stringify(Array.from(detections[0].descriptor));
          validatedPhoto = file;
          setStatus(status, "Face verified. Ready to register.", "success");
          return true;
        } finally {
          URL.revokeObjectURL(imageUrl);
        }
      } catch (error) {
        setStatus(status, error.message || "Unable to check the selected photo.", "error");
        return false;
      }
    }

    photoInput.addEventListener("change", async () => {
      const file = photoInput.files[0];
      if (!file) return;
      preview.src = URL.createObjectURL(file);
      preview.classList.remove("d-none");
      await scanPhoto(file);
    });

    cameraButton.addEventListener("click", async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({video: true});
        video.srcObject = stream;
        cameraBox.classList.remove("d-none");
        captureButton.classList.remove("d-none");
        cameraButton.classList.add("d-none");
        setStatus(status, "Camera ready. Center your face and take a photo.");
      } catch (error) {
        setStatus(status, "Camera access failed. Allow camera permission or upload a photo.", "error");
      }
    });

    captureButton.addEventListener("click", () => {
      if (!video.videoWidth || !video.videoHeight) {
        setStatus(status, "Camera is not ready yet. Please wait a moment.", "error");
        return;
      }
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      canvas.getContext("2d").drawImage(video, 0, 0);
      canvas.toBlob(async blob => {
        if (!blob) {
          setStatus(status, "Could not capture the photo. Please try again.", "error");
          return;
        }
        const file = new File([blob], "student-face.jpg", {type: "image/jpeg"});
        const transfer = new DataTransfer();
        transfer.items.add(file);
        photoInput.files = transfer.files;
        preview.src = URL.createObjectURL(file);
        preview.classList.remove("d-none");
        if (stream) stream.getTracks().forEach(track => track.stop());
        stream = null;
        cameraBox.classList.add("d-none");
        captureButton.classList.add("d-none");
        cameraButton.classList.remove("d-none");
        await scanPhoto(file);
      }, "image/jpeg", 0.92);
    });

    registerForm.addEventListener("submit", async event => {
      if (submitting) return;
      event.preventDefault();
      const password = document.getElementById("password").value;
      const confirmation = document.getElementById("confirm_password").value;
      if (password !== confirmation) {
        setStatus(status, "Passwords do not match.", "error");
        return;
      }
      const file = photoInput.files[0];
      if (validatedPhoto !== file || !descriptorInput.value) {
        if (!await scanPhoto(file)) return;
      }
      submitting = true;
      HTMLFormElement.prototype.submit.call(registerForm);
    });

    loadFaceModels(message => setStatus(status, message)).then(() => {
      setStatus(status, "Face recognition is ready. Capture or upload your photo.");
    }).catch(error => {
      setStatus(status, error.message || "Face recognition models could not load.", "error");
    });

    window.addEventListener("beforeunload", () => {
      if (stream) stream.getTracks().forEach(track => track.stop());
    });
  }

  const attendancePanel = document.getElementById("attendance-panel");
  if (attendancePanel) {
    const video = document.getElementById("attendance-video");
    const placeholder = document.getElementById("attendance-placeholder");
    const status = document.getElementById("attendance-status");
    const startButton = document.getElementById("attendance-start");
    const result = document.getElementById("attendance-result");
    const studentId = Number(attendancePanel.dataset.studentId);
    let stream;
    let scanning = false;
    let checking = false;
    let stopped = false;

    function stopCamera() {
      scanning = false;
      if (stream) stream.getTracks().forEach(track => track.stop());
      stream = null;
      video.srcObject = null;
      placeholder.classList.remove("d-none");
    }

    async function scanLoop() {
      if (!scanning || checking || stopped) return;
      if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
        checking = true;
        try {
          const detections = await faceapi.detectAllFaces(
            video, new faceapi.TinyFaceDetectorOptions({inputSize: 320, scoreThreshold: 0.5})
          ).withFaceLandmarks().withFaceDescriptors();
          if (detections.length !== 1) {
            setStatus(status, detections.length
              ? "Only one face should be visible."
              : "Center your face in the camera.");
          } else {
            const response = await fetch("/api/student/attendance/mark", {
              method: "POST",
              headers: {"Content-Type": "application/json"},
              body: JSON.stringify({
                student_id: studentId,
                face_descriptor: Array.from(detections[0].descriptor)
              })
            });
            const data = await response.json();
            if (response.ok && data.ok) {
              stopped = true;
              stopCamera();
              result.textContent = data.marked
                ? `Attendance marked Present · ${data.date} at ${data.time}`
                : `${data.message} · ${data.date} at ${data.time}`;
              result.classList.remove("d-none");
              setStatus(status, "Attendance verified.", "success");
              return;
            }
            if (response.status === 403 && data.error === "Face does not match the selected student.") {
              setStatus(status, "Face does not match this student. Choose the correct name.", "error");
            } else {
              throw new Error(data.error || `Attendance check failed (HTTP ${response.status}).`);
            }
          }
        } catch (error) {
          setStatus(status, error.message || "Unable to verify attendance.", "error");
        } finally {
          checking = false;
        }
      }
      if (scanning && !stopped) window.setTimeout(scanLoop, 1000);
    }

    async function startCamera() {
      if (scanning || stopped) return;
      startButton.disabled = true;
      setStatus(status, "Requesting camera access…");
      try {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          throw new Error("Camera access requires HTTPS or localhost in a supported browser.");
        }
        await loadFaceModels(message => setStatus(status, message));
        stream = await navigator.mediaDevices.getUserMedia({video: true});
        video.srcObject = stream;
        await video.play();
        placeholder.classList.add("d-none");
        startButton.classList.add("d-none");
        scanning = true;
        setStatus(status, "Camera is on. Look at the camera to verify attendance.");
        scanLoop();
      } catch (error) {
        startButton.disabled = false;
        startButton.classList.remove("d-none");
        setStatus(status, error.message || "Unable to open the camera. Allow permission and try again.", "error");
      }
    }

    startButton.addEventListener("click", startCamera);
    if (attendancePanel.dataset.alreadyAttended === "true") {
      stopped = true;
      startButton.classList.add("d-none");
      setStatus(status, "Attendance is already marked for today.", "success");
    } else {
      startCamera();
    }
    window.addEventListener("beforeunload", stopCamera);
  }
})();
