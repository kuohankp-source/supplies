// Firebase 網頁設定（這些值本來就公開，安全靠 Firestore 安全規則）。
// env：'test' 會在畫面上方顯示「測試環境」。2026-12-10 起這個專案就是正式環境（老闆決定沿用，不另建）。
window.SUPPLIES_CONFIG = {
  env: 'prod',
  firebase: {
    apiKey: 'AIzaSyB18PHeoY2PUrD4nz-jGu98IGTeTvVw9Uk',
    authDomain: 'supplies-test-eb3312.firebaseapp.com',
    projectId: 'supplies-test-eb3312',
    appId: '1:547675388608:web:c461a5ae58e6e33b61cb25'
  }
};
