import java.util.Properties
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
    id("rust")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

// Only the instrumentation APK needs the disposable encrypted account.
val syncWorkerAssets = layout.buildDirectory.dir("generated/syncWorker/androidTest")
val generateSyncWorkerFixture = tasks.register<Exec>("generateSyncWorkerFixture") {
    val generator = rootProject.file("../../tests/sync-worker.mjs")
    val bindings = rootProject.file("../../../../packages/wasm/pkg")
    inputs.files(
        generator,
        bindings.resolve("taskies_crypto_wasm.js"),
        bindings.resolve("taskies_crypto_wasm_bg.wasm"),
        bindings.resolve("taskies_wasm.js"),
        bindings.resolve("taskies_wasm_bg.wasm"),
    )
    outputs.file(syncWorkerAssets.map { it.file("sync-worker.json") })
    commandLine("node", generator.absolutePath, syncWorkerAssets.get().asFile.absolutePath)
}

tasks.matching { it.name.startsWith("merge") && it.name.endsWith("AndroidTestAssets") }.configureEach {
    dependsOn(generateSyncWorkerFixture)
}

android {
    compileSdk = 37
    namespace = "app.taskies"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        applicationId = "app.taskies"
        minSdk = 24
        targetSdk = 37
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "1.0")
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }
    lint {
        textReport = true
        textOutput = layout.buildDirectory.file("reports/lint.txt").get().asFile
    }
    buildTypes {
        getByName("debug") {
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {
                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        getByName("release") {
            optimization {
               enable = true
            }
            proguardFiles(
                *fileTree(".") {
                  include("**/*.pro")
                  exclude("build/**")
                }.files.toTypedArray()
            )
        }
    }
    compileOptions {
        isCoreLibraryDesugaringEnabled = true
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    buildFeatures {
        buildConfig = true
        compose = true
    }
    sourceSets.getByName("androidTest") {
        java.srcDir(rootProject.file("../../tests/android"))
        manifest.srcFile(rootProject.file("../../tests/android/AndroidManifest.xml"))
        assets.srcDir(syncWorkerAssets.get().asFile)
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
    }
}

rust {
    rootDirRel = "../../../"
}

dependencies {
    // Reminder wall-clock rules use java.time on every supported Android version.
    coreLibraryDesugaring("com.android.tools:desugar_jdk_libs:2.1.5")
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.lifecycle:lifecycle-process:2.10.0")
    // Home screen widgets (docs/widgets.md).
    implementation("androidx.glance:glance-appwidget:1.1.1")
    implementation("androidx.datastore:datastore-preferences-core:1.1.1")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.1")
    // Scheduled backups and sync while the app is closed (BackupWorker.kt, docs/backup.md;
    // SyncWorker.kt, docs/sync.md).
    implementation("androidx.work:work-runtime-ktx:2.10.1")
    // Security keys and passkeys that unlock end-to-end encryption (CredentialPlugin.kt,
    // docs/e2ee.md); the Play services part serves Android 13 and earlier.
    implementation("androidx.credentials:credentials:1.6.0")
    implementation("androidx.credentials:credentials-play-services-auth:1.6.0")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

apply(from = file("tauri.build.gradle.kts"))
