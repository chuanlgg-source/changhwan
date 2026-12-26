package kr.or.gytennis.auto

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.JsResult
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var tvBookingInfo: TextView
    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private val targetUrl = "https://www.gytennis.or.kr/"

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = filePathCallback ?: return@registerForActivityResult
        val uris = if (result.resultCode == Activity.RESULT_OK) {
            result.data?.data?.let { arrayOf(it) }
        } else {
            null
        }
        callback.onReceiveValue(uris)
        filePathCallback = null
    }

    private val userScriptText: String by lazy {
        assets.open("gytennis_auto.user.js").bufferedReader().use { it.readText() }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        webView = findViewById(R.id.webView)
        tvBookingInfo = findViewById(R.id.tvBookingInfo)
        findViewById<Button>(R.id.btnHome).setOnClickListener { webView.loadUrl(targetUrl) }
        findViewById<Button>(R.id.btnReload).setOnClickListener { webView.reload() }

        webView.addJavascriptInterface(BookingBridge(), "AndroidBridge")

        with(webView.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            javaScriptCanOpenWindowsAutomatically = true
            setSupportMultipleWindows(false)
            mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            useWideViewPort = true
            loadWithOverviewMode = true
        }

        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(webView, true)

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val url = request?.url?.toString() ?: return false
                if (url.startsWith("http://") || url.startsWith("https://")) {
                    return false
                }
                return handleExternalScheme(url)
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                if (url != null && url.contains("gytennis.or.kr")) {
                    // 중복 주입 방지 후 자동예약 유저스크립트 실행
                    val wrapper = """
                        (function() {
                            if (document.getElementById('gyt-panel')) return;
                            $userScriptText
                        })();
                    """.trimIndent()
                    view?.evaluateJavascript(wrapper, null)
                }
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                this@MainActivity.filePathCallback?.onReceiveValue(null)
                this@MainActivity.filePathCallback = filePathCallback
                val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "text/plain"
                }
                return try {
                    fileChooserLauncher.launch(Intent.createChooser(intent, "PWD.txt 선택"))
                    true
                } catch (e: Exception) {
                    this@MainActivity.filePathCallback = null
                    false
                }
            }

            override fun onJsAlert(view: WebView?, url: String?, message: String?, result: JsResult?): Boolean {
                AlertDialog.Builder(this@MainActivity)
                    .setMessage(message)
                    .setPositiveButton("확인") { _, _ -> result?.confirm() }
                    .setCancelable(false)
                    .show()
                return true
            }

            override fun onJsConfirm(view: WebView?, url: String?, message: String?, result: JsResult?): Boolean {
                AlertDialog.Builder(this@MainActivity)
                    .setMessage(message)
                    .setPositiveButton("확인") { _, _ -> result?.confirm() }
                    .setNegativeButton("취소") { _, _ -> result?.cancel() }
                    .setCancelable(false)
                    .show()
                return true
            }
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack()
                } else {
                    finish()
                }
            }
        })

        webView.loadUrl(targetUrl)
    }

    inner class BookingBridge {
        @JavascriptInterface
        fun setBookingInfo(info: String) {
            runOnUiThread {
                if (info.isBlank()) {
                    tvBookingInfo.visibility = View.GONE
                } else {
                    tvBookingInfo.text = "📌 결제 진행중: $info"
                    tvBookingInfo.visibility = View.VISIBLE
                }
            }
        }

        @JavascriptInterface
        fun clearBookingInfo() {
            runOnUiThread {
                tvBookingInfo.text = ""
                tvBookingInfo.visibility = View.GONE
            }
        }
    }

    private fun handleExternalScheme(url: String): Boolean {
        return try {
            if (url.startsWith("intent://")) {
                val intent = Intent.parseUri(url, Intent.URI_INTENT_SCHEME)
                val info = packageManager.resolveActivity(intent, 0)
                if (info != null) {
                    startActivity(intent)
                } else {
                    val fallback = intent.getStringExtra("browser_fallback_url")
                    if (fallback != null) {
                        webView.loadUrl(fallback)
                    } else {
                        val pkg = intent.`package`
                        if (pkg != null) {
                            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=$pkg")))
                        }
                    }
                }
                true
            } else {
                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                true
            }
        } catch (e: Exception) {
            Toast.makeText(this, "결제 앱 실행 실패: ${e.message}", Toast.LENGTH_SHORT).show()
            false
        }
    }
}
