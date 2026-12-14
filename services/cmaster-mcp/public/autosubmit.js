// 自动提交带 data-autosubmit 的表单（登录交接：交接码经表单 POST，不放在 URL 里）
(function () {
  var f = document.querySelector('form[data-autosubmit]');
  if (f) f.submit();
})();
