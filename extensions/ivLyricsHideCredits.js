// NAME: ivLyrics Hide Credits
// AUTHOR: 지훈
// DESCRIPTION: ivLyrics 가사 화면 하단의 "가사 제공자 · 싱크 제작자" 표시를 숨김 (확장 관리 창에서 켜고 끄기)
// VERSION: 1.2.1
//
// ivLyrics는 이 표시를 .lyrics-credit-footer 요소 하나로 그립니다
// (일반 화면, ivLyrics 전체화면, Fullscreen 확장 안 모두 같은 요소).
// 이 확장은 그 요소만 CSS로 숨기며, ivLyrics 파일은 수정하지 않습니다.
// 오른쪽 위 프로필 버튼 → "확장 관리"에서 켜고 끌 수 있고, 설정은 저장됩니다.

(function ivLyricsHideCredits() {
    if (!document.head || !window.Spicetify?.LocalStorage) {
        setTimeout(ivLyricsHideCredits, 300);
        return;
    }
    if (window.__ivlHideCreditsLoaded) return;
    window.__ivlHideCreditsLoaded = true;

    const STORAGE_KEY = "ivl-hide-credits:enabled";

    const readEnabled = () => {
        try {
            const v = Spicetify.LocalStorage.get(STORAGE_KEY);
            return v === null || v === undefined ? true : v === "true"; // 처음엔 숨김(켜짐)
        } catch (e) { return true; }
    };
    const saveEnabled = (v) => {
        try { Spicetify.LocalStorage.set(STORAGE_KEY, String(v)); } catch (e) { /* ignore */ }
    };

    const style = document.createElement("style");
    style.id = "ivl-hide-credits-style";
    style.textContent = `
.lyrics-credit-footer {
    display: none !important;
}
`;

    function apply(enabled) {
        if (enabled) {
            if (!style.isConnected) document.head.appendChild(style);
        } else {
            style.remove();
        }
    }

    let enabled = readEnabled();
    apply(enabled);

    // 켜고 끄기 ("확장 관리" 창의 스위치)
    function toggle() {
        enabled = !enabled;
        saveEnabled(enabled);
        apply(enabled);
    }
    (window.jihoonExtensions ||= {})["ivLyricsHideCredits.js"] = { isOn: () => enabled, toggle };
})();
