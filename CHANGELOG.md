## [1.4.8](https://github.com/appium/appium-linux-driver/compare/v1.4.7...v1.4.8) (2026-12-29)

### Bug Fixes

* do not run GTK 4 widget commands as a click ([#75](https://github.com/appium/appium-linux-driver/issues/75)) ([7a505ce](https://github.com/appium/appium-linux-driver/commit/7a505ce788a7bce5656369870a2f8b60be36f063))

## [1.4.7](https://github.com/appium/appium-linux-driver/compare/v1.4.6...v1.4.7) (2026-12-28)

### Performance Improvements

* visit shared ancestors once per class chain step ([#72](https://github.com/appium/appium-linux-driver/issues/72)) ([1cacb31](https://github.com/appium/appium-linux-driver/commit/1cacb3166b62c29acc8c371092fca342817978d3))

## [1.4.6](https://github.com/appium/appium-linux-driver/compare/v1.4.5...v1.4.6) (2026-12-27)

### Performance Improvements

* avoid revisiting overlapping siblings in class chain searches ([#71](https://github.com/appium/appium-linux-driver/issues/71)) ([2e6c809](https://github.com/appium/appium-linux-driver/commit/2e6c8098dac0aa996ff84f406b62f047d842b944))

## [1.4.5](https://github.com/appium/appium-linux-driver/compare/v1.4.4...v1.4.5) (2026-12-25)

### Performance Improvements

* read only the node data that is needed ([#69](https://github.com/appium/appium-linux-driver/issues/69)) ([fdc605c](https://github.com/appium/appium-linux-driver/commit/fdc605c5a2837cdd29110bd35c11114a980ebda0))

## [1.4.4](https://github.com/appium/appium-linux-driver/compare/v1.4.3...v1.4.4) (2026-12-25)

### Miscellaneous Chores

* **deps:** bump png from 0.17.16 to 0.18.1 in /native ([#66](https://github.com/appium/appium-linux-driver/issues/66)) ([cb24fad](https://github.com/appium/appium-linux-driver/commit/cb24fad89dd4dedea6a170d1abff0f802effa227))

## [1.4.3](https://github.com/appium/appium-linux-driver/compare/v1.4.2...v1.4.3) (2026-12-24)

### Miscellaneous Chores

* auto-merge non-breaking Cargo updates and upgrade jpeg-encoder ([#68](https://github.com/appium/appium-linux-driver/issues/68)) ([fedbebb](https://github.com/appium/appium-linux-driver/commit/fedbebb18314624296208a7eae2f71d1bc8fd0f2))

## [1.4.2](https://github.com/appium/appium-linux-driver/compare/v1.4.1...v1.4.2) (2026-12-24)

### Miscellaneous Chores

* **deps:** bump async-io from 2.6.0 to 2.7.0 in /native ([#67](https://github.com/appium/appium-linux-driver/issues/67)) ([43064b6](https://github.com/appium/appium-linux-driver/commit/43064b6fddb518ae697e686110bd34b4f1c9f5f4))
* **deps:** bump base64 from 0.22.1 to 0.23.1 in /native ([#63](https://github.com/appium/appium-linux-driver/issues/63)) ([05546be](https://github.com/appium/appium-linux-driver/commit/05546be06de48c974a5e7bcec95e09ce009a55cc))
* **deps:** bump libloading from 0.8.9 to 0.9.1 in /native ([#64](https://github.com/appium/appium-linux-driver/issues/64)) ([7aaa7bb](https://github.com/appium/appium-linux-driver/commit/7aaa7bb3aecb164900df11cd17ae651b6d52f8bb))

## [1.4.1](https://github.com/appium/appium-linux-driver/compare/v1.4.0...v1.4.1) (2026-12-24)

### Performance Improvements

* stop XPath evaluation at the first match for findElement ([#62](https://github.com/appium/appium-linux-driver/issues/62)) ([7737aac](https://github.com/appium/appium-linux-driver/commit/7737aacf67c84ebcd7e3068925cfd01cac85a751))

## [1.4.0](https://github.com/appium/appium-linux-driver/compare/v1.3.4...v1.4.0) (2026-12-22)

### Features

* add the elementsCacheOverflowPolicy setting ([#61](https://github.com/appium/appium-linux-driver/issues/61)) ([e4c7dd9](https://github.com/appium/appium-linux-driver/commit/e4c7dd97a82c482e27ea43bd0a691dcbbdbfafe2))

## [1.3.4](https://github.com/appium/appium-linux-driver/compare/v1.3.3...v1.3.4) (2026-12-21)

### Bug Fixes

* report a click whose AT-SPI action fails ([#58](https://github.com/appium/appium-linux-driver/issues/58)) ([d1d376b](https://github.com/appium/appium-linux-driver/commit/d1d376b5a3b2c41e44c81509dbad611533426631))

## [1.3.3](https://github.com/appium/appium-linux-driver/compare/v1.3.2...v1.3.3) (2026-12-21)

### Bug Fixes

* evaluate XPath in a child process with memory and time limits ([#57](https://github.com/appium/appium-linux-driver/issues/57)) ([5ce6bef](https://github.com/appium/appium-linux-driver/commit/5ce6befa06b63b10cfaee180efb3006071053665))

## [1.3.2](https://github.com/appium/appium-linux-driver/compare/v1.3.1...v1.3.2) (2026-12-21)

### Bug Fixes

* refuse window commands for a hidden window ([#56](https://github.com/appium/appium-linux-driver/issues/56)) ([703729c](https://github.com/appium/appium-linux-driver/commit/703729c5b18fdb8eb753a6e6e1ce7f9b44484fbe))

## [1.3.1](https://github.com/appium/appium-linux-driver/compare/v1.3.0...v1.3.1) (2026-12-21)

### Bug Fixes

* measure intervals with the monotonic clock, wait with asyncbox utils ([#55](https://github.com/appium/appium-linux-driver/issues/55)) ([de02543](https://github.com/appium/appium-linux-driver/commit/de02543d966645d76d5b0cec4b2546dabee553af))

## [1.3.0](https://github.com/appium/appium-linux-driver/compare/v1.2.0...v1.3.0) (2026-12-21)

### Features

* add closeWindow ([#54](https://github.com/appium/appium-linux-driver/issues/54)) ([d1d64a4](https://github.com/appium/appium-linux-driver/commit/d1d64a49f5aa1fb58d926b214aa26af4cef46006))

## [1.2.0](https://github.com/appium/appium-linux-driver/compare/v1.1.0...v1.2.0) (2026-12-20)

### Features

* add an AAC audio track to the video stream ([#50](https://github.com/appium/appium-linux-driver/issues/50)) ([ee1e775](https://github.com/appium/appium-linux-driver/commit/ee1e7750658481e4fc9070b576e427606524f612))

## [1.1.0](https://github.com/appium/appium-linux-driver/compare/v1.0.0...v1.1.0) (2026-12-20)

### Features

* stream the screen as H.264 video over BiDi ([#49](https://github.com/appium/appium-linux-driver/issues/49)) ([cf79e7b](https://github.com/appium/appium-linux-driver/commit/cf79e7b6250b0faa549be1f0e44167c41128f96e))

## 1.0.0 (2026-12-20)

### Features

* add configure-kde-session and make the window and screenshot tests read the screen size ([#24](https://github.com/appium/appium-linux-driver/issues/24)) ([d133d7e](https://github.com/appium/appium-linux-driver/commit/d133d7ec5fef5d9594715782ef0ab2c18d355f59))
* add predicate string and class chain locators ([#7](https://github.com/appium/appium-linux-driver/issues/7)) ([35cc14c](https://github.com/appium/appium-linux-driver/commit/35cc14c04ec9175ae1fe3e94e1c5993d36c4ce22))
* add the application under test and its management ([#39](https://github.com/appium/appium-linux-driver/issues/39)) ([d0780cd](https://github.com/appium/appium-linux-driver/commit/d0780cdafdbca4dc8fd42aefb5fab1392ec70476))
* add window handles and window-scoped lookups ([#6](https://github.com/appium/appium-linux-driver/issues/6)) ([9a93cab](https://github.com/appium/appium-linux-driver/commit/9a93cab6202f423075a79695a5e519a11674dbdb))
* check in the doctor that KWin trusts the helper ([#25](https://github.com/appium/appium-linux-driver/issues/25)) ([5d2f05e](https://github.com/appium/appium-linux-driver/commit/5d2f05e2dd82f4a5321e0a6786df3c1d6ecebcbe))
* check the at-spi2-core package and the KWin decoration theme in the doctor ([#30](https://github.com/appium/appium-linux-driver/issues/30)) ([15317d3](https://github.com/appium/appium-linux-driver/commit/15317d3ef25867fe148dcb185ecc30f6f131aa82))
* check the session environment, compositor, channels and GNOME extension in the doctor ([#23](https://github.com/appium/appium-linux-driver/issues/23)) ([db541ac](https://github.com/appium/appium-linux-driver/commit/db541acc83c87fa635ccff661aac4756b0303309))
* forward BiDi to the web view Chromedriver and stream the screen over BiDi ([#41](https://github.com/appium/appium-linux-driver/issues/41)) ([a4eca10](https://github.com/appium/appium-linux-driver/commit/a4eca105f5fe6569c7255df6415edcc4142bd48d))
* inject input through KWin and test on KDE ([#14](https://github.com/appium/appium-linux-driver/issues/14)) ([fc861b3](https://github.com/appium/appium-linux-driver/commit/fc861b3328305fe12f0aea7fb26e9cdae64075fc))
* inject pointer and keyboard input through libei ([#12](https://github.com/appium/appium-linux-driver/issues/12)) ([dd0497b](https://github.com/appium/appium-linux-driver/commit/dd0497ba47fe9a6181155c0b293e2edbc9164404))
* list the monitors of the session with linux: listDisplays ([#28](https://github.com/appium/appium-linux-driver/issues/28)) ([c97686d](https://github.com/appium/appium-linux-driver/commit/c97686d6f64797e31a8760c6197968c03bd2f74f))
* merge install-gnome-extension and uninstall-gnome-extension into configure-gnome-session ([#26](https://github.com/appium/appium-linux-driver/issues/26)) ([4ce399f](https://github.com/appium/appium-linux-driver/commit/4ce399f92d6abab022492e0b81e42b18ddcf3512))
* read and change window geometry through the compositor ([#17](https://github.com/appium/appium-linux-driver/issues/17)) ([3cbde82](https://github.com/appium/appium-linux-driver/commit/3cbde82a9f0985ab338ced0e4748a08e4b0b8343))
* read and move windows on GNOME through a Shell extension ([#19](https://github.com/appium/appium-linux-driver/issues/19)) ([95c55ad](https://github.com/appium/appium-linux-driver/commit/95c55ad7f7ad6c4be829610e58de072b8c797380))
* return the element that has the keyboard focus with getActiveElement ([#37](https://github.com/appium/appium-linux-driver/issues/37)) ([67a010b](https://github.com/appium/appium-linux-driver/commit/67a010ba21193e894479a8299884206f2547a07c))
* run W3C pointer actions through the compositor ([#18](https://github.com/appium/appium-linux-driver/issues/18)) ([bc9a050](https://github.com/appium/appium-linux-driver/commit/bc9a0503f5946f5da4e8f0ba682f22220c7396c4))
* run W3C wheel actions and linux: scroll through the compositor ([#20](https://github.com/appium/appium-linux-driver/issues/20)) ([a54312f](https://github.com/appium/appium-linux-driver/commit/a54312f884463a749ffab1defc05b0c2f8308bf9))
* scaffold the Linux driver ([#1](https://github.com/appium/appium-linux-driver/issues/1)) ([b7dda9b](https://github.com/appium/appium-linux-driver/commit/b7dda9bf5a411f6730031c0551961d5761a9a5f2))
* set and read the text of the clipboard with linux: setClipboard and linux: getClipboard ([#22](https://github.com/appium/appium-linux-driver/issues/22)) ([0c7a664](https://github.com/appium/appium-linux-driver/commit/0c7a6647ffcde080e8d4072e4784fab224418b78))
* support GNOME Shell 49 in the window extension ([#31](https://github.com/appium/appium-linux-driver/issues/31)) ([e82e9fb](https://github.com/appium/appium-linux-driver/commit/e82e9fbd519d8277f5a3a4e353fdfe4f2e14ff19))
* support GNOME Shell 51, and pick the functional test images from the desktop versions they carry ([#35](https://github.com/appium/appium-linux-driver/issues/35)) ([b8d7d2e](https://github.com/appium/appium-linux-driver/commit/b8d7d2ebc112f21768e0f1664f6ef12605a10cbe))
* switch between native and web view contexts ([#40](https://github.com/appium/appium-linux-driver/issues/40)) ([d4c5f05](https://github.com/appium/appium-linux-driver/commit/d4c5f05012a241f46059b15d1565490405502bea))
* take a screenshot of each display or of one with linux: screenshots ([#29](https://github.com/appium/appium-linux-driver/issues/29)) ([830fac7](https://github.com/appium/appium-linux-driver/commit/830fac7d25d5964d7bda1d957990f4a2df539281))
* take screenshots of the screen and of an element ([#21](https://github.com/appium/appium-linux-driver/issues/21)) ([cbf05b4](https://github.com/appium/appium-linux-driver/commit/cbf05b421c726f38fb8d623215554167920f3356))
* type any Unicode character through the helper ([#16](https://github.com/appium/appium-linux-driver/issues/16)) ([162a20b](https://github.com/appium/appium-linux-driver/commit/162a20b49b5203eda4d243c1c06f856fd93d56b2))
* type through the helper and run W3C key actions ([#15](https://github.com/appium/appium-linux-driver/issues/15)) ([26e1c93](https://github.com/appium/appium-linux-driver/commit/26e1c936ff283225440b6b24491a698dbe198634))

### Bug Fixes

* address the findings of the post-merge review of the scaffold ([#2](https://github.com/appium/appium-linux-driver/issues/2)) ([e33be37](https://github.com/appium/appium-linux-driver/commit/e33be370a979bde90d8f68f8571259cee122b231))
* do not let the KDE session script test depend on the binaries of the checkout ([#45](https://github.com/appium/appium-linux-driver/issues/45)) ([ff8c3f7](https://github.com/appium/appium-linux-driver/commit/ff8c3f76d86a0899af69a0d0ef846499b1202386))
* harden the helper's input backend ([#13](https://github.com/appium/appium-linux-driver/issues/13)) ([659ce36](https://github.com/appium/appium-linux-driver/commit/659ce36861b64aecc2894dc17ad907dfae925ac0))
* read the keymap of Mutter when libxkbcommon writes names and pads the keys ([#32](https://github.com/appium/appium-linux-driver/issues/32)) ([28777f6](https://github.com/appium/appium-linux-driver/commit/28777f630a175ddf54056b982498d3ee5b979fda))
* read the properties of Qt accessibles one by one ([#8](https://github.com/appium/appium-linux-driver/issues/8)) ([b06cbdc](https://github.com/appium/appium-linux-driver/commit/b06cbdcb4f435333dcdaf64bff7896b909de11bd))
* refuse a pointer position that is on no monitor ([#27](https://github.com/appium/appium-linux-driver/issues/27)) ([2365d7e](https://github.com/appium/appium-linux-driver/commit/2365d7e01cd1930666df44f721910c785ec71e96))
* restore the frame that a window had before a full screen on GNOME Shell 51 ([#34](https://github.com/appium/appium-linux-driver/issues/34)) ([1eeaeac](https://github.com/appium/appium-linux-driver/commit/1eeaeac03d94382e8a5d296154d06496036643ab))

### Performance Improvements

* explore the earliest branch first when only the first match is needed ([#9](https://github.com/appium/appium-linux-driver/issues/9)) ([09e3dc5](https://github.com/appium/appium-linux-driver/commit/09e3dc57ffa9b607121efcdfbade4a0595f54e02))
* read only the attributes that the XPath expression names ([#3](https://github.com/appium/appium-linux-driver/issues/3)) ([706fdc5](https://github.com/appium/appium-linux-driver/commit/706fdc5984d270549f575883a98e554b2db2a003))

### Miscellaneous Chores

* rename the package to @appium/linux-driver, set version 1.0.0, move the helper to native/helper ([#43](https://github.com/appium/appium-linux-driver/issues/43)) ([ef64235](https://github.com/appium/appium-linux-driver/commit/ef6423535e39d3b5d03662f4eda03b115694ca6c))

### Code Refactoring

* start function names with a verb, keep private helpers last ([#4](https://github.com/appium/appium-linux-driver/issues/4)) ([7d90d16](https://github.com/appium/appium-linux-driver/commit/7d90d16a5e638b5c7c7dbd80a571efe76c092f72))
