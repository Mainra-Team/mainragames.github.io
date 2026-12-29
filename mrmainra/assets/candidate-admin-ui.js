(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const client = window.createCandidateAdmin && window.createCandidateAdmin({
    mode: window.MAINRA_ADMIN_MODE,
    url: window.MAINRA_ADMIN_URL,
    key: window.MAINRA_ADMIN_PUBLISHABLE_KEY
  }, window.fetch.bind(window));
  const tabs = {
    catalog: ['Katalog & Featured','Edit katalog','Edit Featured','Tambah game','Sync Play Store'],
    reviews: ['Ulasan','Kirim balasan','Simpan draft','AI Reply','Sync ulasan'],
    analytics: ['Analitik','Sync Android Vitals','Sync konversi','Sync tracks & listings'],
    commerce: ['IAP & Refund','Sync pembelian','Acknowledge pembelian','Sync refund'],
    social: ['Social Broadcast','Publikasikan','Jadwalkan','Sync Buffer','AI Generator'],
    inbox: ['Pesan Masuk','Balas','Tandai sudah dibaca','Arsipkan','Hapus'],
    access: ['Akses Admin','Tambah admin','Cabut akses','Kelola kredensial']
  };
  const cols = {
    games: ['Katalog game', [['title','Game'],['id','Package'],['category','Kategori'],['status','Status'],['platform','Platform'],['rating','Rating'],['featured','Featured'],['releaseDate','Rilis']]],
    highlight: ['Featured di beranda', [['gameId','Package'],['customTitle','Judul'],['active','Aktif'],['lastUpdated','Pembaruan']]],
    reviews: ['Ulasan tersimpan', [['game_id','Game'],['author_name','Penulis'],['star_rating','Rating'],['content','Ulasan'],['lang','Bahasa'],['review_timestamp','Tanggal'],['reply_text','Balasan / draft'],['replySentAt','Waktu publikasi tersimpan']]],
    vitals: ['Android Vitals tersimpan', [['game_id','Game'],['crash_rate','Crash rate'],['anr_rate','ANR rate'],['distinct_users','Pengguna'],['health_status','Status'],['synced_at','Sinkronisasi terakhir']]],
    conversions: ['Konversi listing tersimpan', [['game_id','Game'],['metric_date','Tanggal'],['country','Negara'],['traffic_source','Sumber'],['visitors','Pengunjung'],['acquisitions','Akuisisi'],['conversion_rate','Conversion rate'],['synced_at','Sinkronisasi terakhir']]],
    products: ['Produk IAP tersimpan', [['game_id','Game'],['sku','SKU'],['title','Judul'],['status','Status'],['purchase_type','Jenis'],['formatted_price','Harga'],['currency','Mata uang'],['synced_at','Sinkronisasi terakhir']]],
    refunds: ['Refund / pembatalan tersimpan', [['game_id','Game'],['voided_time_millis','Waktu'],['voided_source_label','Sumber'],['voided_reason_label','Alasan'],['voided_quantity','Kuantitas'],['is_fraud_or_chargeback','Fraud / chargeback'],['synced_at','Sinkronisasi terakhir']]],
    social: ['Riwayat broadcast', [['title','Judul'],['content','Konten'],['channels','Kanal'],['status','Status tersimpan'],['published_at','Waktu tersimpan']]],
    inbox: ['Pesan masuk tersimpan', [['name','Nama'],['email','Email'],['subject','Subjek'],['message','Pesan'],['status','Status tersimpan'],['reply_notes','Catatan'],['created_at','Waktu']]]
  };
  let epoch = 0, activeTab = 'catalog', data = null, userEmail = '', lockTimer = 0;
  function node(tag,text,cls) {
    const el = document.createElement(tag);
    if (text !== undefined) el.textContent = text;
    if (cls) el.className = cls;
    return el;
  }
  function status(el,msg,bad = false) {
    el.textContent = msg;
    el.classList.toggle('error',bad);
  }
  function clearPrivate() {
    data = null; userEmail = '';
    $('tabContent').replaceChildren(); $('accountEmail').textContent = '';
    $('filter').value = ''; $('filter').disabled = true;
    status($('tabStatus'),'');
    clearTimeout(lockTimer);
  }
  function showLogin(msg = '',bad=false) {
    epoch++;
    clearPrivate();
    $('adminShell').hidden = true;
    $('loginView').hidden = false;
    $('loginPassword').value = '';
    $('loginEmail').disabled = !client?.ready;
    $('loginPassword').disabled = !client?.ready;
    $('loginBtn').disabled = !client?.ready;
    $('cancelBtn').hidden = true;
    status($('loginStatus'),msg || (client?.ready ? 'Gunakan akun studio yang terdaftar.' : 'Admin belum aktif. Hubungi pengelola.'),bad);
  }
  function busy(value) {
    $('navigation').querySelectorAll('button').forEach(b => b.disabled = value);
    $('refreshBtn').disabled = value;
    $('filter').disabled = value || !data;
  }
  function armLock(expiresAt) {
    clearTimeout(lockTimer);
    // Never retain private content after token expiry or a 15-minute idle window.
    const remaining = Math.max(0, Math.min(900000, Number(expiresAt) - Date.now() - 1000));
    lockTimer = setTimeout(() => {
      showLogin('Sesi admin berakhir. Silakan masuk kembali.');
      void client.signOut();
    }, Number.isFinite(remaining) ? remaining : 60000);
  }
  function value(row,key) {
    const v = row[key];
    if (v === null || v === undefined || v === '') return '—';
    if (typeof v === 'boolean') return v ? 'Ya' : 'Tidak';
    if (['review_timestamp','voided_time_millis'].includes(key) && Number.isFinite(Number(v))) {
      const d = new Date(Number(v));
      return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString('id-ID');
    }
    if (Array.isArray(v)) return v.filter(x => typeof x === 'string').join(', ') || '—';
    return typeof v === 'string' || typeof v === 'number' ? String(v) : '—';
  }
  function render() {
    if (!data) return;
    const content = $('tabContent');
    content.replaceChildren();
    if (activeTab === 'access') {
      const card = node('section',undefined,'card account-data');
      card.append(node('h2','Akses terverifikasi'),node('p',userEmail),node('p','Keanggotaan admin kandidat telah diverifikasi. Hak akses: hanya baca.'));
      content.append(card); return;
    }
    const filter = $('filter').value.trim().toLowerCase();
    for (const result of data.results) {
      const [title,fields] = cols[result.key];
      const card = node('section',undefined,'card');
      const head = node('div',undefined,'card-head');
      head.append(node('h2',title));
      card.append(head);
      if (result.error) {
        card.append(node('p','Data tidak tersedia. Tidak ada perubahan yang dilakukan.','unavailable'));
        content.append(card); continue;
      }
      const source = result.key === 'highlight'
        ? result.rows.filter(row => row.key === 'highlight' && row.value && typeof row.value === 'object').map(row => row.value)
        : result.rows;
      const rows = source.filter(row => !filter || fields.some(([key]) => value(row,key).toLowerCase().includes(filter)));
      head.append(node('small',rows.length + ' / ' + source.length + ' ditampilkan' + (source.length >= result.limit ? ' · batas hasil ' + result.limit : '')));
      if (!rows.length) {
        card.append(node('p',filter ? 'Tidak ada hasil yang cocok.' : 'Tidak ada data dalam hasil snapshot kandidat.','empty'));
        content.append(card); continue;
      }
      const wrap = node('div',undefined,'table-wrap');
      wrap.tabIndex = 0; wrap.setAttribute('aria-label',title);
      const table = node('table'), thead = node('thead'), tr = node('tr');
      fields.forEach(([,label]) => {const th=node('th',label);th.scope='col';tr.append(th);});
      thead.append(tr); table.append(thead);
      const tbody = node('tbody');
      for (const row of rows) {
        const line = node('tr');
        fields.forEach(([key]) => line.append(node('td',value(row,key))));
        tbody.append(line);
      }
      table.append(tbody); wrap.append(table); card.append(wrap); content.append(card);
    }
  }
  async function selectTab(tab) {
    if (!Object.prototype.hasOwnProperty.call(tabs,tab) || $('adminShell').hidden) return;
    activeTab = tab;
    const turn = ++epoch;
    data = null;
    $('tabContent').replaceChildren();
    $('filter').value = '';
    $('tabTitle').textContent = tabs[tab][0];
    $('navigation').querySelectorAll('button').forEach(btn => {
      if(btn.dataset.tab===tab) btn.setAttribute('aria-current','page');
      else btn.removeAttribute('aria-current');
    });
    $('integrationControls').replaceChildren();
    tabs[tab].slice(1).forEach(label => {
      const btn = node('button',label + ' · nonaktif');
      btn.type = 'button'; btn.disabled = true; btn.title = 'Tidak tersedia pada kandidat read-only.';
      $('integrationControls').append(btn);
    });
    busy(true); status($('tabStatus'),'Memverifikasi akses dan memuat snapshot…');
    try {
      const loaded = await client.readTab(tab);
      if (turn !== epoch || $('adminShell').hidden) return;
      data = loaded;
      userEmail = loaded.user.email;
      $('accountEmail').textContent = userEmail;
      const failures = loaded.results.filter(x => x.error).length;
      status($('tabStatus'),failures ? 'Sebagian data tidak tersedia. Bagian yang berhasil tetap dapat dilihat.' : 'Snapshot berhasil dibaca. Tidak ada perubahan data.',!!failures);
      render();
      armLock(loaded.expiresAt);
      busy(false);
    } catch (e) {
      if (turn !== epoch) return;
      showLogin(e?.code === 'AUTH' ? 'Akses tidak berlaku. Silakan masuk kembali.' : 'Verifikasi sesi atau koneksi gagal. Silakan masuk kembali.',true);
    }
  }
  $('loginForm').addEventListener('submit',async e => {
    e.preventDefault();
    if (!client?.ready || $('loginBtn').disabled) return;
    const attempt = ++epoch;
    $('loginBtn').disabled = true; $('loginEmail').disabled = true; $('loginPassword').disabled = true;
    $('cancelBtn').hidden = false;
    const email = $('loginEmail').value, password = $('loginPassword').value;
    $('loginPassword').value = '';
    status($('loginStatus'),'Memverifikasi akun admin...');
    try {
      const user = await client.signIn(email,password);
      if (attempt !== epoch) return;
      $('loginView').hidden = true; $('adminShell').hidden = false;
      $('accountEmail').textContent = user.email;
      userEmail = user.email;
      await selectTab('catalog');
    } catch(e) {
      if (attempt !== epoch) return;
      showLogin(e?.code === 'AUTH' ? 'Email, kata sandi, atau izin admin tidak valid.' : 'Login tidak tersedia. Coba lagi.', true);
    }
  });
  $('cancelBtn').addEventListener('click',() => {
    client?.cancel(); showLogin('Login dibatalkan.');
  });
  $('logoutBtn').addEventListener('click',() => {
    showLogin('Anda telah keluar dari sesi lokal.'); void client?.signOut();
  });
  $('navigation').querySelectorAll('[data-tab]').forEach(btn=>btn.addEventListener('click',()=>void selectTab(btn.dataset.tab)));
  $('refreshBtn').addEventListener('click',()=>void selectTab(activeTab));
  $('filter').addEventListener('input',render);
  // Prevent browser back/forward cache from reviving a private shell.
  window.addEventListener('pagehide',() => { client?.cancel(); showLogin(); });
  showLogin();
})();
