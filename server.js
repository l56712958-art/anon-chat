
<!-- ... existing code ... -->
  <style>
    /* ... existing code ... */
    #onlineBtn, .header-online-btn {
      display: none !important;
    }
    /* ... existing code ... */
  </style>
<!-- ... existing code ... -->
      <button class="menu-item" type="button" id="toggleParticipantsBtn" onclick="toggleParticipantsCollapse()">
        <span>👥 רשימת משתתפים (<span id="menuUsersCount">0</span>)</span>
        <span id="participantsChevron">▴</span>
      </button>
      <div class="participants-menu-list" id="menuParticipantsList">
        <div class="participant-row" style="color:var(--muted);">אין משתתפים</div>
      </div>
<!-- ... existing code ... -->
