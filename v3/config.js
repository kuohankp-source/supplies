// Firebase 網頁設定（這些值本來就公開，安全靠 Firestore 安全規則）。
// env：'test' 會在畫面上方顯示「測試環境」；正式專案建立後另外換成正式的設定。
window.SUPPLIES_CONFIG = {
  env: 'test',
  firebase: {
    apiKey: 'AIzaSyB18PHeoY2PUrD4nz-jGu98IGTeTvVw9Uk',
    authDomain: 'supplies-test-eb3312.firebaseapp.com',
    projectId: 'supplies-test-eb3312',
    appId: '1:547675388608:web:c461a5ae58e6e33b61cb25'
  },
  // GAS Web App：送出通報後呼叫它立刻發 Discord（網址公開沒關係，webhook 只在 GAS 裡）
  notifyUrl: 'https://script.google.com/macros/s/AKfycbwnw-AUxgERiWLSLRXUa8olE765JBIUFtn1MJ2jtOCpCSbzwZGY6A4sF6jAO4y0ODanfg/exec'
};
