// Opens the demo in the visitor's language.
(() => {
  const languages = document.currentScript.dataset.languages.split(" ");
  const find = (wanted) => languages.find((language) => language.toLowerCase() === wanted) || languages.find((language) => language.toLowerCase().split("-")[0] === wanted.split("-")[0]);
  // Chinese is written in two ways: the region or script says which.
  const chinese = (wanted) => (/^zh\b/.test(wanted) ? (/hant|tw|hk|mo/.test(wanted) ? "zh-TW" : "zh-CN") : undefined);
  let language;
  for (const wanted of (navigator.languages || []).map((value) => value.toLowerCase())) {
    language = chinese(wanted) || find(wanted);
    if (language) break;
  }
  location.replace((language || "en") + "/index.html");
})();
