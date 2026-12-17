(() => {
  const loadFaceModels = async onProgress => {
    if (!window.faceapi) {
      throw new Error("face-api.js did not load from /static/vendor/face-api.min.js.");
    }

    const modelPath = document.querySelector('meta[name="face-model-path"]')?.content;
    if (!modelPath) {
      throw new Error("The face model folder URL is missing from this page.");
    }

    const models = [
      {
        name: "Tiny face detector",
        manifest: "tiny_face_detector_model-weights_manifest.json",
        net: faceapi.nets.tinyFaceDetector,
        load: () => faceapi.nets.tinyFaceDetector.loadFromUri(modelPath)
      },
      {
        name: "Face landmarks",
        manifest: "face_landmark_68_model-weights_manifest.json",
        net: faceapi.nets.faceLandmark68Net,
        load: () => faceapi.nets.faceLandmark68Net.loadFromUri(modelPath)
      },
      {
        name: "Face recognition",
        manifest: "face_recognition_model-weights_manifest.json",
        net: faceapi.nets.faceRecognitionNet,
        load: () => faceapi.nets.faceRecognitionNet.loadFromUri(modelPath)
      }
    ];

    const pending = models.filter(model => !model.net.isLoaded);
    if (onProgress && pending.length) {
      onProgress(`Loading ${pending.map(model => model.name).join(", ")} from ${modelPath}…`);
    }

    await Promise.all(pending.map(async model => {
      const manifestUrl = new URL(model.manifest, new URL(modelPath, window.location.href));
      try {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(new Error(`timed out after 20 seconds loading from ${manifestUrl}`));
          }, 20000);
          Promise.resolve()
            .then(async () => {
              const response = await fetch(manifestUrl, {cache: "no-cache"});
              if (!response.ok) {
                throw new Error(`HTTP ${response.status} ${response.statusText} for ${manifestUrl}`);
              }
              await response.json();
              await model.load();
            })
            .then(resolve, error => {
              const detail = error && error.message ? error.message : String(error);
              reject(new Error(`${model.name} model failed from ${manifestUrl}: ${detail}`));
            })
            .finally(() => clearTimeout(timer));
        });
      } catch (error) {
        throw new Error(`${model.name}: ${error.message || String(error)}`);
      }
    }));

    if (onProgress) onProgress("Face recognition models are ready.");
  };

  window.smartAttendLoadFaceModels = loadFaceModels;
})();
