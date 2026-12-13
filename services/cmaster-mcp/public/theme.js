// 按系统设置选择 CMASTER 深 / 浅主题（data-mode），并跟随系统切换
(function () {
  var mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;
  function apply() { document.documentElement.setAttribute('data-mode', mq && mq.matches ? 'light' : 'dark'); }
  apply();
  if (mq && mq.addEventListener) mq.addEventListener('change', apply);
})();
