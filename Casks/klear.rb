cask "klear" do
  arch arm: "arm64", intel: "x86_64"

  version "1.3.0"
  sha256 arm:   "3e788dd40346b6649aac8af45f4b4d5f5ecb2cc742fc52b6418f91c52969451f",
         intel: "b9ce5bab3ed749ca4c2ceebccc5a85d5c7fff70d60440a8ef4fd887f822d0f1e"

  url "https://github.com/dluci8441-a11y/Klear/releases/download/v#{version}/Klear-v#{version}-#{arch}.dmg"
  name "Klear"
  desc "Safe, reversible macOS cleaner and space organizer with zero permanent deletes"
  homepage "https://github.com/dluci8441-a11y/Klear"

  depends_on macos: ">= :monterey"

  app "Klear.app"

  zap trash: [
    "~/Library/Application Support/Klear",
    "~/Library/Caches/Klear",
    "~/Library/Preferences/com.klear.app.plist",
  ]

  caveats <<~EOS
    Klear community builds are ad-hoc signed rather than notarized with a paid Apple Developer ID.
    If macOS Gatekeeper blocks launch, remove the quarantine attribute once:
      xattr -dr com.apple.quarantine /Applications/Klear.app
  EOS
end
