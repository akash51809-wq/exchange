(function ($) {
	"use strict";

	// Fast non-blocking loader dismiss so login/dashboard pages respond immediately
	function hideLoader() {
		var el = $("#global-loader");
		if (el.length && el.is(":visible")) {
			el.stop(true, true).fadeOut(120);
		}
	}

	$(hideLoader);
	$(window).on("load", hideLoader);
	setTimeout(hideLoader, 200);
})(jQuery);
