cask "klear" do
  arch arm: "arm64", intel: "x86_64"

  version "1.7.0"
  sha256 arm:   "5b8ac6b12fdf0cedaf5942e1d6848ed22a01834b3579b146b01a378fe17e6af6",
         intel: "6df0088906a818a7045c32c293c07b1a6f2fd7ee9a387aa01a9362164ab6e0f7"

  url "https://github.com/dluci8441-a11y/Klear/releases/download/v#{version}/Klear-v#{version}-#{arch}.dmg"
  name "Klear"
  desc "Safe, reversible macOS cleaner and space organizer with zero permanent deletes"
  homepage "https://github.com/dluci8441-a11y/Klear"

  depends_on macos: ">= :monterey"

  app "Klear.app"

  zap trash: [
    "~/Library/Application Support/Klear",
    "~/Library/Logs/Klear",
    "~/Library/Caches/com.klear.app",
    "~/Library/WebKit/com.klear.app",
    "~/Library/Preferences/com.klear.app.plist",
    "~/Library/Saved Application State/com.klear.app.savedState",
  ]

  caveats <<~EOS
    Klear community builds are ad-hoc signed rather than notarized with a paid Apple Developer ID.
    If macOS Gatekeeper blocks launch, remove the quarantine attribute once:
      xattr -dr com.apple.quarantine /Applications/Klear.app
  EOS
end
